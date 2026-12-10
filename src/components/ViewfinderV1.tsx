import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type MutableRefObject,
} from "react";
import type { ReferenceRole } from "../../shared/contracts";
import { aspectRatioToCss } from "../lib/aspect";
import { listFilmRolls, type FilmRollRecord } from "../lib/history-db";
import { formatExifBarLines } from "../lib/exif";
import {
  prepareReferenceImage,
  prepareWorkingMaster,
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { triggerTactileTick } from "../lib/tactile";
import {
  ApertureIcon,
  ArrowLeftIcon,
  CloseIcon,
  FilmRollIcon,
  MicIcon,
  PhotoTrayPlusIcon,
  RecipeBookmarkIcon,
  ReferencePlusIcon,
  RerollIcon,
  StarIcon,
} from "./Icons";

export const QUADRANT_PILLS = [
  "黑白银盐",
  "彩色负片",
  "暗调舞台",
  "电影叙事",
  "清透空气",
  "古典印相",
] as const;

export type QuadrantPill = (typeof QUADRANT_PILLS)[number];

const REFERENCE_ROLE_OPTIONS: ReadonlyArray<{
  id: ReferenceRole;
  label: string;
}> = [
  { id: "tone_color", label: "仅借影调色彩" },
  { id: "material_wardrobe", label: "借材质衣着" },
  { id: "composite", label: "双图自由合成" },
];

const ACCEPTED_PHOTO_TYPES =
  ".HEIC,.HEIF,.JPG,.PNG,image/heic,image/heif,image/jpeg,image/png";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function buildCompactExifChip(master: PreparedMasterImage): string {
  if (!master.exif.hasExif) {
    return `${master.width}×${master.height} · ${master.aspectRatio}`;
  }
  const lines = formatExifBarLines(master.exif, master.aspectRatio);
  const parts = lines.secondary
    .split(" · ")
    .filter((p) => p && p !== master.aspectRatio)
    .slice(0, 4);
  if (lines.primary && parts.length > 0) {
    return `${lines.primary} · ${parts.join(" · ")}`;
  }
  return lines.primary || `${master.width}×${master.height} · ${master.aspectRatio}`;
}

export interface ViewfinderV1Props {
  master: PreparedMasterImage | null;
  referenceImage?: PreparedReferenceImage | null;
  referenceRole?: ReferenceRole;
  onMasterLoaded: (master: PreparedMasterImage, autoScope?: QuadrantPill) => void;
  onClearMaster?: () => void;
  onOpenRoll?: (roll: FilmRollRecord) => void;
  onReferenceLoaded?: (refImage: PreparedReferenceImage) => void;
  onReferenceRoleChange?: (role: ReferenceRole) => void;
  onClearReference?: () => void;
  onStartBlindPick: (scope?: QuadrantPill) => void;
  onOpenDrawer?: (initialTab?: "recipes" | "history") => void;
  onOpenRecipesDrawer?: () => void;
  onSurgicalSubmit?: (instruction: string) => void;
  surgicalBusy?: boolean;
  externalNotice?: string | null;
  onDismissExternalNotice?: () => void;
  openMasterPickerRef?: MutableRefObject<(() => void) | null>;
}

export function ViewfinderV1({
  master,
  referenceImage = null,
  referenceRole = "tone_color",
  onMasterLoaded,
  onClearMaster,
  onOpenRoll,
  onReferenceLoaded,
  onReferenceRoleChange,
  onClearReference,
  onStartBlindPick,
  onOpenDrawer,
  onOpenRecipesDrawer,
  onSurgicalSubmit,
  surgicalBusy = false,
  externalNotice = null,
  onDismissExternalNotice,
  openMasterPickerRef,
}: ViewfinderV1Props) {
  const masterInputId = useId();
  const refInputId = useId();
  const masterInputRef = useRef<HTMLInputElement | null>(null);
  const refInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const pendingScopeRef = useRef<QuadrantPill | null>(null);
  const rollThumbUrlsRef = useRef<Record<string, string>>({});

  const [decodingMaster, setDecodingMaster] = useState(false);
  const [decodingRef, setDecodingRef] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [refPanelOpen, setRefPanelOpen] = useState(false);
  const [surgicalText, setSurgicalText] = useState("");
  const [listeningVoice, setListeningVoice] = useState(false);
  const [selectedEmptyScope, setSelectedEmptyScope] = useState<QuadrantPill | null>(null);
  const [recentRolls, setRecentRolls] = useState<FilmRollRecord[]>([]);
  const [rollThumbs, setRollThumbs] = useState<Record<string, string>>({});

  const speechSupported = getSpeechRecognitionCtor() !== null;

  useEffect(() => {
    if (!openMasterPickerRef) return;
    openMasterPickerRef.current = () => {
      if (!decodingMaster) {
        pendingScopeRef.current = null;
        masterInputRef.current?.click();
      }
    };
    return () => {
      openMasterPickerRef.current = null;
    };
  }, [openMasterPickerRef, decodingMaster]);

  // Load recent local film rolls for the Empty State Light-Table filmstrip
  useEffect(() => {
    if (master) return;

    let cancelled = false;
    function revokeThumbs() {
      for (const url of Object.values(rollThumbUrlsRef.current)) {
        revokeObjectUrlSafe(url);
      }
      rollThumbUrlsRef.current = {};
    }

    listFilmRolls()
      .then((items) => {
        if (cancelled) return;
        const limited = items.slice(0, 10);
        revokeThumbs();
        const nextMap: Record<string, string> = {};
        for (const item of limited) {
          if (item.masterBlob instanceof Blob) {
            nextMap[item.id] = URL.createObjectURL(item.masterBlob);
          }
        }
        rollThumbUrlsRef.current = nextMap;
        setRecentRolls(limited);
        setRollThumbs(nextMap);
      })
      .catch(() => {
        if (!cancelled) {
          setRecentRolls([]);
          setRollThumbs({});
        }
      });

    return () => {
      cancelled = true;
      revokeThumbs();
    };
  }, [master]);

  async function processMasterFile(file: File) {
    if (decodingMaster) return;
    setDecodingMaster(true);
    setErrorBanner(null);
    setInlineNotice(null);

    const queuedScope = pendingScopeRef.current ?? undefined;
    pendingScopeRef.current = null;

    try {
      const prepared = await prepareWorkingMaster(file);
      triggerTactileTick();
      setSelectedEmptyScope(null);
      onMasterLoaded(prepared, queuedScope);
    } catch (err) {
      setErrorBanner(
        err instanceof Error && err.message
          ? err.message
          : "原片读取失败，请确认格式为 HEIC / JPG / PNG"
      );
    } finally {
      setDecodingMaster(false);
    }
  }

  async function processReferenceFile(file: File) {
    if (!onReferenceLoaded || decodingRef) return;
    setDecodingRef(true);
    setErrorBanner(null);
    setInlineNotice(null);

    try {
      const prepared = await prepareReferenceImage(file);
      triggerTactileTick();
      onReferenceLoaded(prepared);
      setRefPanelOpen(true);
    } catch (err) {
      setErrorBanner(
        err instanceof Error && err.message
          ? err.message
          : "参考图读取失败，请更换图片后重试"
      );
    } finally {
      setDecodingRef(false);
    }
  }

  function handleMasterInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) {
      void processMasterFile(file);
    } else {
      pendingScopeRef.current = null;
    }
  }

  function handleRefInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) {
      void processReferenceFile(file);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void processMasterFile(file);
    }
  }

  function handleOpenMasterPicker(withScope?: QuadrantPill) {
    if (decodingMaster) return;
    pendingScopeRef.current = withScope ?? null;
    if (withScope) {
      setSelectedEmptyScope(withScope);
    } else {
      setSelectedEmptyScope(null);
    }
    masterInputRef.current?.click();
  }

  function handleReferenceButtonClick() {
    if (referenceImage || refPanelOpen) {
      setRefPanelOpen((prev) => !prev);
      return;
    }
    if (onReferenceLoaded) {
      setRefPanelOpen(true);
      return;
    }
    setInlineNotice("双图参考将在后续版本接入");
  }

  function handleDrawerOpen(tab: "recipes" | "history") {
    triggerTactileTick();
    if (tab === "recipes" && onOpenRecipesDrawer) {
      onOpenRecipesDrawer();
      return;
    }
    if (onOpenDrawer) {
      onOpenDrawer(tab);
    }
  }

  function handleStartVoice() {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    if (listeningVoice && recognitionRef.current) {
      recognitionRef.current.stop();
      setListeningVoice(false);
      return;
    }

    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = (event) => {
        const transcript = event.results?.[0]?.[0]?.transcript?.trim();
        if (transcript) {
          setSurgicalText((prev) => (prev ? `${prev} ${transcript}` : transcript));
        }
      };
      rec.onerror = () => setListeningVoice(false);
      rec.onend = () => setListeningVoice(false);
      recognitionRef.current = rec;
      setListeningVoice(true);
      rec.start();
    } catch {
      setListeningVoice(false);
    }
  }

  function handleSurgicalFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onSurgicalSubmit || surgicalBusy) return;
    const trimmed = surgicalText.trim();
    if (!trimmed) return;
    triggerTactileTick();
    onSurgicalSubmit(trimmed);
  }

  const compactExif = master ? buildCompactExifChip(master) : null;

  return (
    <main className="darkroom-shell h-[100dvh] w-full overflow-hidden">
      <input
        id={masterInputId}
        ref={masterInputRef}
        type="file"
        accept={ACCEPTED_PHOTO_TYPES}
        onChange={handleMasterInputChange}
        className="sr-only"
      />
      <input
        id={refInputId}
        ref={refInputRef}
        type="file"
        accept={ACCEPTED_PHOTO_TYPES}
        onChange={handleRefInputChange}
        className="sr-only"
      />

      {/* Single-Row Native Header */}
      {!master ? (
        <header className="lt-header flex h-12 shrink-0 items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="lt-led-amber inline-block h-2 w-2 shrink-0 rounded-full"
            />
            <span className="truncate text-[16px] font-semibold tracking-tight text-[var(--ink-primary)]">
              Marc Photo
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="font-optic rounded-full border border-[rgba(228,168,75,0.45)] bg-[rgba(228,168,75,0.1)] px-2.5 py-0.5 text-[10.5px] font-semibold tracking-[0.06em] text-[var(--accent-amber)]">
              NB3
            </span>
            <button
              type="button"
              onClick={() => handleDrawerOpen("recipes")}
              aria-label="打开配方与胶卷盒"
              title="配方与胶卷盒"
              className="lt-pill flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--accent-amber)]"
            >
              <RecipeBookmarkIcon size={15} />
            </button>
          </div>
        </header>
      ) : (
        <header className="lt-header grid h-12 shrink-0 grid-cols-[auto_1fr_auto] items-center gap-2 px-3">
          <button
            type="button"
            onClick={() => {
              triggerTactileTick();
              onClearMaster?.();
            }}
            aria-label="返回暗房首页"
            className="lt-nav-pill flex h-8 cursor-pointer items-center gap-1 px-3 text-[12.5px] font-medium"
          >
            <ArrowLeftIcon size={14} />
            <span>返回</span>
          </button>

          <h1 className="truncate text-center text-[14.5px] font-semibold text-[var(--ink-primary)]">
            观片台
          </h1>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={handleReferenceButtonClick}
              aria-expanded={refPanelOpen}
              aria-label="添加或管理参考图"
              className={`flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium ${
                referenceImage ? "lt-pill-amber" : "lt-pill"
              }`}
            >
              <ReferencePlusIcon size={13} />
              <span>{referenceImage ? "参考 ✓" : "参考图"}</span>
            </button>

            <button
              type="button"
              onClick={() => handleOpenMasterPicker()}
              disabled={decodingMaster}
              aria-label="重选照片"
              title="重选照片"
              className="lt-pill flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:opacity-50"
            >
              <RerollIcon size={13} />
            </button>
          </div>
        </header>
      )}

      {/* Non-blocking status / error / Image 2 role panel */}
      {errorBanner ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--accent-red)]/45 bg-[var(--accent-red)]/12 px-4 py-1.5 text-[12px] text-[var(--ink-primary)]"
        >
          <span className="truncate">{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            aria-label="关闭错误提示"
            className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ) : null}

      {inlineNotice || externalNotice ? (
        <div
          role="status"
          aria-live="polite"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--accent-amber)]/35 bg-[#19150E] px-4 py-1.5 text-[12px] text-[var(--accent-amber)]"
        >
          <span className="truncate">{inlineNotice ?? externalNotice}</span>
          <button
            type="button"
            onClick={() => {
              setInlineNotice(null);
              onDismissExternalNotice?.();
            }}
            aria-label="关闭提示"
            className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ) : null}

      {master && refPanelOpen ? (
        <section
          aria-label="参考图单职责设定"
          className="lt-deck flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-3 py-2"
        >
          <div className="flex min-w-0 items-center gap-2">
            {referenceImage ? (
              <img
                src={referenceImage.workingObjectUrl}
                alt="参考图缩略图"
                className="h-9 w-9 shrink-0 rounded-[8px] border border-white/15 object-cover"
              />
            ) : (
              <div className="lt-oled flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] text-[var(--ink-muted)]">
                <ReferencePlusIcon size={15} />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {REFERENCE_ROLE_OPTIONS.map((opt) => {
                const active = referenceRole === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      triggerTactileTick();
                      onReferenceRoleChange?.(opt.id);
                    }}
                    className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] transition-colors ${
                      active
                        ? "lt-pill-amber font-medium"
                        : "lt-pill text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {onReferenceLoaded ? (
              <button
                type="button"
                disabled={decodingRef}
                onClick={() => refInputRef.current?.click()}
                className="lt-pill cursor-pointer rounded-full px-2.5 py-1 text-[11px] text-[var(--ink-primary)] disabled:opacity-50"
              >
                {decodingRef ? "载入中…" : referenceImage ? "换参考图" : "选参考图"}
              </button>
            ) : null}
            {referenceImage && onClearReference ? (
              <button
                type="button"
                onClick={() => {
                  onClearReference();
                  setRefPanelOpen(false);
                }}
                aria-label="移除参考图"
                className="lt-pill cursor-pointer rounded-full px-2.5 py-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                移除
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setRefPanelOpen(false)}
                aria-label="收起参考图面板"
                className="cursor-pointer p-1 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <CloseIcon size={14} />
              </button>
            )}
          </div>
        </section>
      ) : null}

      {/* EMPTY STATE: Backlit Analog Light-Table Landing */}
      {!master ? (
        <div className="flex min-h-0 flex-1 flex-col justify-between">
          <section
            aria-label="暗房观片灯箱台面"
            className="flex min-h-0 flex-1 items-center justify-center px-4 py-3"
            onDragOver={(e) => {
              e.preventDefault();
              if (!dragActive) setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
          >
            <div
              onClick={() => handleOpenMasterPicker()}
              className={`lighttable-mat relative flex h-full max-h-[470px] w-full max-w-[390px] cursor-pointer flex-col items-center justify-center px-6 py-8 text-center transition-all ${
                dragActive ? "border-[var(--accent-amber)] brightness-110" : ""
              }`}
            >
              {/* Subtle Print-Easel Corner Crop Hairlines */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-4 top-4 h-4 w-4 border-l border-t border-white/25"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute right-4 top-4 h-4 w-4 border-r border-t border-white/25"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-4 left-4 h-4 w-4 border-b border-l border-white/25"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-4 right-4 h-4 w-4 border-b border-r border-white/25"
              />

              <div className="mb-4 text-[var(--ink-primary)]/90">
                {decodingMaster ? (
                  <ApertureIcon size={46} className="animate-spin text-[var(--accent-amber)]" />
                ) : (
                  <PhotoTrayPlusIcon size={54} />
                )}
              </div>

              <h1 className="text-[17px] font-semibold tracking-[0.01em] text-[var(--ink-primary)]">
                {decodingMaster
                  ? "正在端正并解析底片信息…"
                  : "放置一张原片到观片台"}
              </h1>

              <button
                type="button"
                disabled={decodingMaster}
                onClick={(e) => {
                  e.stopPropagation();
                  handleOpenMasterPicker();
                }}
                className="lt-amber-cta mt-5 flex h-11 cursor-pointer items-center justify-center px-7 text-[14px] font-semibold disabled:cursor-wait disabled:opacity-65"
              >
                {decodingMaster ? "读取中…" : "选择相册照片"}
              </button>

              <p className="mt-3 text-[11px] text-[var(--ink-muted)]/90">
                支持 HEIC / JPG / PNG · 本地解码不上传
              </p>
            </div>
          </section>

          {/* Bottom Analog Filmstrip Archive & Style Preset Deck */}
          <footer className="lt-deck shrink-0 pb-3 pt-2">
            <div
              aria-hidden="true"
              className="mx-auto mb-2 h-1 w-9 rounded-full bg-white/15"
            />

            <div className="mb-1.5 flex items-center justify-between px-4">
              <span className="text-[11.5px] font-medium text-[var(--ink-muted)]">
                胶卷档案
              </span>
              <button
                type="button"
                onClick={() => handleDrawerOpen("history")}
                className="cursor-pointer text-[11.5px] text-[var(--accent-amber)]/90 hover:text-[var(--accent-amber)]"
              >
                {recentRolls.length > 0 ? `查看全部 (${recentRolls.length})` : "历史与配方盒"}
              </button>
            </div>

            <div className="filmstrip-rail py-1">
              <div aria-hidden="true" className="filmstrip-sprockets" />

              {recentRolls.length > 0 ? (
                <div className="no-scrollbar flex items-center gap-2 overflow-x-auto px-3.5 py-2">
                  {recentRolls.map((roll) => {
                    const thumb = rollThumbs[roll.id];
                    return (
                      <button
                        key={roll.id}
                        type="button"
                        onClick={() => {
                          triggerTactileTick();
                          onOpenRoll?.(roll);
                        }}
                        title={`${roll.label} (${roll.tier})`}
                        aria-label={`打开历史成片 ${roll.label}`}
                        className="group relative h-[52px] w-[52px] shrink-0 cursor-pointer overflow-hidden rounded-[7px] border border-white/15 bg-[#18181D] transition-transform active:scale-95"
                      >
                        {thumb ? (
                          <img
                            src={thumb}
                            alt={roll.label}
                            className="h-full w-full object-cover"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => handleDrawerOpen("history")}
                  className="flex w-full cursor-pointer items-center gap-2 overflow-hidden px-3.5 py-2 text-left"
                >
                  {[0, 1, 2].map((idx) => (
                    <span
                      key={idx}
                      aria-hidden="true"
                      className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-[7px] border border-white/10 bg-white/[0.03] text-white/20"
                    >
                      <FilmRollIcon size={15} />
                    </span>
                  ))}
                  <span className="ml-1.5 text-[11.5px] text-[var(--ink-muted)]">
                    冲印成片自动归档至此
                  </span>
                </button>
              )}

              <div aria-hidden="true" className="filmstrip-sprockets" />
            </div>

            <div
              role="region"
              aria-label="选片后直入风格预设"
              className="no-scrollbar flex items-center gap-2 overflow-x-auto px-3.5 pt-2.5"
            >
              {QUADRANT_PILLS.map((pill) => {
                const selected = selectedEmptyScope === pill;
                return (
                  <button
                    key={pill}
                    type="button"
                    disabled={decodingMaster}
                    onClick={() => {
                      triggerTactileTick();
                      handleOpenMasterPicker(pill);
                    }}
                    className={`h-8 shrink-0 cursor-pointer rounded-full px-3.5 text-[12px] transition-colors disabled:opacity-50 ${
                      selected ? "lt-pill-amber font-medium" : "lt-pill"
                    }`}
                  >
                    {pill}
                  </button>
                );
              })}
            </div>
          </footer>
        </div>
      ) : (
        /* LOADED STATE: Full-Bleed Staging Canvas + Light-Table Action Deck */
        <div className="flex min-h-0 flex-1 flex-col justify-between">
          <section
            aria-label="已装入原片预览"
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#070709] px-2.5 py-2.5"
          >
            <img
              src={master.workingObjectUrl}
              alt="已导入的原始底片预览"
              style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
              className="block max-h-full max-w-full rounded-[12px] object-contain shadow-[0_18px_46px_rgba(0,0,0,0.85)]"
            />

            {compactExif ? (
              <span className="lt-glass-chip font-optic pointer-events-none absolute bottom-4 left-1/2 max-w-[90%] -translate-x-1/2 truncate rounded-full px-3 py-1 text-[10.5px] text-[var(--ink-primary)]/90">
                {compactExif}
              </span>
            ) : null}
          </section>

          <section
            aria-label="暗房盲盒与直修操作台"
            className="lt-deck shrink-0 space-y-2.5 px-3 pb-3 pt-2.5"
          >
            {/* Row 1: Primary Warm-Amber CTA + Recipe Vault Pill */}
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={surgicalBusy}
                onClick={() => {
                  triggerTactileTick();
                  onStartBlindPick(undefined);
                }}
                className="lt-amber-cta flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 px-4 text-[14px] font-semibold disabled:opacity-55"
              >
                <span>自由摇 3 张小样</span>
              </button>

              <button
                type="button"
                disabled={surgicalBusy}
                onClick={() => handleDrawerOpen("recipes")}
                className="lt-pill-amber flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-4 text-[13px] font-medium disabled:opacity-55"
              >
                <StarIcon size={14} filled />
                <span>我的配方</span>
              </button>
            </div>

            {/* Row 2: Horizontal Style Quadrant Pills */}
            <div
              role="region"
              aria-label="风格象限直选"
              className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5"
            >
              {QUADRANT_PILLS.map((pill) => (
                <button
                  key={pill}
                  type="button"
                  disabled={surgicalBusy}
                  onClick={() => {
                    triggerTactileTick();
                    onStartBlindPick(pill);
                  }}
                  className="lt-pill h-8 shrink-0 cursor-pointer rounded-full px-3.5 text-[12px] hover:text-[var(--accent-amber)] disabled:opacity-55"
                >
                  {pill}
                </button>
              ))}
            </div>

            {/* Row 3: Direct 2K Surgical Instruction Bar */}
            {onSurgicalSubmit ? (
              <form
                onSubmit={handleSurgicalFormSubmit}
                className="flex items-center gap-2"
              >
                <div className="lt-oled relative flex h-10 min-w-0 flex-1 items-center rounded-full px-1.5 transition-colors focus-within:border-[var(--accent-amber)]">
                  {speechSupported ? (
                    <button
                      type="button"
                      onClick={handleStartVoice}
                      aria-label={listeningVoice ? "停止语音输入" : "语音输入直修指令"}
                      className={`ml-0.5 flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
                        listeningVoice
                          ? "text-[var(--accent-red)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <MicIcon size={14} />
                    </button>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="ml-1.5 flex h-7 w-5 shrink-0 items-center justify-center text-[var(--ink-muted)]/55"
                    >
                      <MicIcon size={13} />
                    </span>
                  )}
                  <input
                    type="text"
                    value={surgicalText}
                    onChange={(e) => setSurgicalText(e.target.value)}
                    disabled={surgicalBusy}
                    placeholder="一句直修指令（如去掉左边路人）…"
                    aria-label="一句话直修指令"
                    className="no-inner-focus h-full min-w-0 flex-1 bg-transparent px-2 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={surgicalBusy || !surgicalText.trim()}
                  className="lt-pill-amber h-10 shrink-0 cursor-pointer rounded-full px-4 text-[12.5px] font-medium disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {surgicalBusy ? "直修中…" : "直修 2K"}
                </button>
              </form>
            ) : null}
          </section>
        </div>
      )}
    </main>
  );
}
