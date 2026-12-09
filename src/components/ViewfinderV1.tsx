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
import { formatExifBarLines } from "../lib/exif";
import {
  prepareReferenceImage,
  prepareWorkingMaster,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { triggerTactileTick } from "../lib/tactile";
import {
  ApertureIcon,
  CloseIcon,
  DiceIcon,
  FilmRollIcon,
  LockIcon,
  MicIcon,
  ReferencePlusIcon,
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

export interface ViewfinderV1Props {
  master: PreparedMasterImage | null;
  referenceImage?: PreparedReferenceImage | null;
  referenceRole?: ReferenceRole;
  onMasterLoaded: (master: PreparedMasterImage) => void;
  onReferenceLoaded?: (refImage: PreparedReferenceImage) => void;
  onReferenceRoleChange?: (role: ReferenceRole) => void;
  onClearReference?: () => void;
  onStartBlindPick: (scope?: QuadrantPill) => void;
  onLockDarkroom: () => void;
  /** M3 hook for D1 drawer (`胶卷/配方盒`) */
  onOpenDrawer?: (initialTab?: "recipes" | "history") => void;
  /** M3 hook for `我的配方` pill -> opens D1 Tab 1 */
  onOpenRecipesDrawer?: () => void;
  /** M3 hook for bottom one-sentence surgical direct edit */
  onSurgicalSubmit?: (instruction: string) => void;
  surgicalBusy?: boolean;
  /** Optional external status/error banner (e.g., surgical/recipe errors or picker prompt) */
  externalNotice?: string | null;
  onDismissExternalNotice?: () => void;
  /** Registers synchronous file-picker trigger for D1 -> V1 handoff */
  openMasterPickerRef?: MutableRefObject<(() => void) | null>;
}

export function ViewfinderV1({
  master,
  referenceImage = null,
  referenceRole = "tone_color",
  onMasterLoaded,
  onReferenceLoaded,
  onReferenceRoleChange,
  onClearReference,
  onStartBlindPick,
  onLockDarkroom,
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

  const [decodingMaster, setDecodingMaster] = useState(false);
  const [decodingRef, setDecodingRef] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [refPanelOpen, setRefPanelOpen] = useState(false);
  const [surgicalText, setSurgicalText] = useState("");
  const [listeningVoice, setListeningVoice] = useState(false);

  const speechSupported = getSpeechRecognitionCtor() !== null;

  useEffect(() => {
    if (!openMasterPickerRef) return;
    openMasterPickerRef.current = () => {
      if (!decodingMaster) {
        masterInputRef.current?.click();
      }
    };
    return () => {
      openMasterPickerRef.current = null;
    };
  }, [openMasterPickerRef, decodingMaster]);

  async function processMasterFile(file: File) {
    if (decodingMaster) return;
    setDecodingMaster(true);
    setErrorBanner(null);
    setInlineNotice(null);

    try {
      const prepared = await prepareWorkingMaster(file);
      triggerTactileTick();
      onMasterLoaded(prepared);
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

  function handleOpenMasterPicker() {
    if (decodingMaster) return;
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
    setInlineNotice("双图参考（Image 2）将在 M3 接入");
  }

  function handleDrawerOpen(tab: "recipes" | "history") {
    triggerTactileTick();
    if (tab === "recipes" && onOpenRecipesDrawer) {
      onOpenRecipesDrawer();
      return;
    }
    if (onOpenDrawer) {
      onOpenDrawer(tab);
      return;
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
      rec.onerror = () => {
        setListeningVoice(false);
      };
      rec.onend = () => {
        setListeningVoice(false);
      };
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

  const exifLines = master
    ? formatExifBarLines(master.exif, master.aspectRatio)
    : null;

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

      {/* Top Optical Control Bar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-void)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent-red)]"
          />
          <span className="font-optic truncate text-[11px] font-medium tracking-[0.18em] text-[var(--ink-primary)] uppercase">
            MARC PHOTO
          </span>
          <span className="font-optic shrink-0 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] tracking-[0.1em] text-[var(--accent-amber)]">
            V1
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {master ? (
            <>
              <button
                type="button"
                onClick={handleReferenceButtonClick}
                aria-expanded={refPanelOpen}
                aria-label="添加或管理参考图"
                className={`flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border px-2 text-[11.5px] transition-colors ${
                  referenceImage
                    ? "border-[var(--accent-amber)]/70 bg-[var(--accent-amber)]/12 text-[var(--accent-amber)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--ink-muted)]"
                }`}
              >
                <ReferencePlusIcon size={14} />
                <span>{referenceImage ? "参考图 ✓" : "+ 参考图"}</span>
              </button>

              <button
                type="button"
                onClick={handleOpenMasterPicker}
                disabled={decodingMaster}
                className="flex h-8 cursor-pointer items-center rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-muted)] disabled:opacity-50"
              >
                重选
              </button>
            </>
          ) : null}

          <button
            type="button"
            onClick={() => handleDrawerOpen("history")}
            aria-label="胶卷与配方盒"
            title="胶卷与配方盒"
            className="flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--ink-muted)] transition-colors hover:border-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <FilmRollIcon size={14} />
            <span className="hidden sm:inline">配方盒</span>
          </button>

          <button
            type="button"
            onClick={onLockDarkroom}
            aria-label="锁定暗房"
            title="锁定暗房"
            className="flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--ink-muted)] transition-colors hover:border-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <LockIcon size={13} />
            <span className="sr-only sm:not-sr-only">锁定暗房</span>
          </button>
        </div>
      </header>

      {/* Non-blocking status / error / Image 2 slot drawer */}
      {errorBanner ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--accent-red)]/40 bg-[var(--accent-red)]/10 px-3.5 py-2 text-[12px] text-[var(--ink-primary)]"
        >
          <span className="truncate">{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            aria-label="关闭错误提示"
            className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ) : null}

      {(inlineNotice || externalNotice) ? (
        <div
          role="status"
          aria-live="polite"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--accent-amber)]/35 bg-[var(--bg-surface)] px-3.5 py-1.5 text-[12px] text-[var(--accent-amber)]"
        >
          <span className="truncate">{inlineNotice ?? externalNotice}</span>
          <button
            type="button"
            onClick={() => {
              setInlineNotice(null);
              onDismissExternalNotice?.();
            }}
            aria-label="关闭提示"
            className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ) : null}

      {master && refPanelOpen ? (
        <section
          aria-label="参考图（Image 2）单职责设定"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-2"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {referenceImage ? (
              <img
                src={referenceImage.workingObjectUrl}
                alt="参考图缩略图"
                className="h-9 w-9 shrink-0 rounded-[2px] border border-[var(--border-hairline)] object-cover"
              />
            ) : (
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[2px] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-muted)]">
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
                    className={`cursor-pointer rounded-[2px] border px-2 py-1 text-[11px] transition-colors ${
                      active
                        ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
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
                className="cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] hover:border-[var(--ink-muted)] disabled:opacity-50"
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
                className="cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-2 py-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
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

      {/* EMPTY STATE: Leica Optical Matte-Black Shutter Dropzone */}
      {!master ? (
        <section
          aria-label="选择相册原片"
          className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-6"
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragActive) setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
        >
          <button
            type="button"
            onClick={handleOpenMasterPicker}
            disabled={decodingMaster}
            className={`group relative flex w-full max-w-[380px] cursor-pointer flex-col items-center justify-center rounded-[2px] border bg-[var(--bg-surface)] px-6 py-14 text-center transition-colors disabled:cursor-wait disabled:opacity-70 ${
              dragActive
                ? "border-[var(--accent-amber)] bg-[var(--bg-elevated)]"
                : "border-[var(--border-hairline)] hover:border-[var(--ink-muted)]"
            }`}
          >
            {/* Precision viewfinder corner reticles */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-3 h-3.5 w-3.5 border-l border-t border-[var(--accent-amber)]/75"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-3 top-3 h-3.5 w-3.5 border-r border-t border-[var(--accent-amber)]/75"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-3 left-3 h-3.5 w-3.5 border-b border-l border-[var(--accent-amber)]/75"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-3 right-3 h-3.5 w-3.5 border-b border-r border-[var(--accent-amber)]/75"
            />

            {/* Shutter ring */}
            <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-void)] transition-transform duration-200 group-hover:scale-[1.03]">
              <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--accent-amber)]/65 text-[var(--accent-amber)]">
                <ApertureIcon
                  size={22}
                  className={decodingMaster ? "animate-spin" : undefined}
                />
              </div>
            </div>

            <span className="font-optic text-[10.5px] tracking-[0.2em] text-[var(--accent-amber)] uppercase">
              {decodingMaster ? "DEVELOPING NEGATIVE…" : "ORIGINAL VIEWFINDER"}
            </span>
            <span className="mt-2 text-[16px] font-medium tracking-[0.02em] text-[var(--ink-primary)]">
              {decodingMaster
                ? "正在端正并提取底片 EXIF…"
                : "选择相册原片 · .HEIC / .JPG / .PNG"}
            </span>
            <span className="font-optic mt-2.5 text-[10.5px] tracking-[0.08em] text-[var(--ink-muted)]">
              LOCAL DECODE · ZERO CLOUD UPLOAD ON IMPORT
            </span>
          </button>
        </section>
      ) : (
        /* LOADED STATE: Top EXIF Bar + ~75% Viewfinder + ~25% Thumb Zone */
        <div className="flex min-h-0 flex-1 flex-col justify-between">
          {/* Top Monospace EXIF Bar */}
          {exifLines ? (
            <section
              aria-label="原片光学参数"
              className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-2"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="font-optic truncate text-[11px] font-medium tracking-[0.04em] text-[var(--ink-primary)]">
                  {exifLines.primary}
                </p>
                <span className="font-optic shrink-0 rounded-[2px] border border-[var(--accent-amber)]/45 bg-[var(--bg-void)] px-1.5 py-0.5 text-[10px] tracking-[0.08em] text-[var(--accent-amber)]">
                  {master.aspectRatio}
                </span>
              </div>
              {exifLines.secondary ? (
                <div className="font-optic mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-tight tracking-[0.02em] text-[var(--ink-muted)]">
                  {exifLines.secondary.split(" · ").map((part, idx) => (
                    <span
                      key={`${part}-${idx}`}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      {idx > 0 ? (
                        <span aria-hidden="true" className="opacity-50">
                          ·
                        </span>
                      ) : null}
                      <span>{part}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Center ~75% Golden Viewfinder Frame */}
          <section
            aria-label="原片取景画幅"
            className="relative min-h-0 flex-1 bg-[var(--bg-void)]"
          >
            <div className="absolute inset-3 flex items-center justify-center">
              <div className="relative flex max-h-full max-w-full items-center justify-center">
                <img
                  src={master.workingObjectUrl}
                  alt="已导入的原始底片预览"
                  style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
                  className="block max-h-full max-w-full rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] object-contain shadow-[0_18px_48px_rgba(0,0,0,0.65)]"
                />
                {/* Optical framing badge */}
                <span className="font-optic pointer-events-none absolute left-2 top-2 rounded-[2px] bg-[#0B0B0C]/75 px-1.5 py-0.5 text-[10px] tracking-[0.12em] text-[var(--ink-primary)] backdrop-blur-xs">
                  00 RAW · {master.width}×{master.height}
                </span>
              </div>
            </div>
          </section>

          {/* Bottom ~25% Thumb Zone */}
          <section
            aria-label="暗房盲盒与象限控制区"
            className="shrink-0 space-y-2.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 pb-3.5 pt-3"
          >
            {/* Primary CTA */}
            <button
              type="button"
              disabled={surgicalBusy}
              onClick={() => {
                triggerTactileTick();
                onStartBlindPick(undefined);
              }}
              className="flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-[2px] bg-[var(--accent-red)] px-4 text-[14.5px] font-medium tracking-[0.04em] text-[var(--ink-primary)] shadow-[0_8px_24px_rgba(226,35,26,0.28)] transition-opacity hover:opacity-92 active:opacity-85 disabled:opacity-55"
            >
              <DiceIcon size={17} />
              <span>自由摇 3 张小样</span>
            </button>

            {/* Horizontal Scrollable Quadrant Pills */}
            <div
              role="region"
              aria-label="风格象限直选"
              className="no-scrollbar flex items-center gap-2 overflow-x-auto py-0.5"
            >
              <button
                type="button"
                disabled={surgicalBusy}
                onClick={() => handleDrawerOpen("recipes")}
                className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[2px] border border-[var(--accent-amber)]/55 bg-[var(--bg-void)] px-3 text-[12px] font-medium text-[var(--accent-amber)] transition-colors hover:border-[var(--accent-amber)] disabled:opacity-55"
              >
                <StarIcon size={13} filled />
                <span>我的配方</span>
              </button>

              {QUADRANT_PILLS.map((pill) => (
                <button
                  key={pill}
                  type="button"
                  disabled={surgicalBusy}
                  onClick={() => {
                    triggerTactileTick();
                    onStartBlindPick(pill);
                  }}
                  className="h-8 shrink-0 cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 text-[12px] text-[var(--ink-primary)] transition-colors hover:border-[var(--accent-amber)]/70 hover:text-[var(--accent-amber)] disabled:opacity-55"
                >
                  {pill}
                </button>
              ))}
            </div>

            {/* M3 Bottom Precision Surgical Input Slot */}
            {onSurgicalSubmit ? (
              <form
                onSubmit={handleSurgicalFormSubmit}
                className="flex items-center gap-2"
              >
                <div className="relative flex min-w-0 flex-1 items-center">
                  <input
                    type="text"
                    value={surgicalText}
                    onChange={(e) => setSurgicalText(e.target.value)}
                    disabled={surgicalBusy}
                    placeholder="输入或语音直修（如去掉左边路人）…"
                    aria-label="一句话直修指令"
                    className={`h-9 w-full rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] pl-3 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:border-[var(--accent-amber)] focus:outline-none ${
                      speechSupported ? "pr-9" : "pr-3"
                    }`}
                  />
                  {speechSupported ? (
                    <button
                      type="button"
                      onClick={handleStartVoice}
                      aria-label={listeningVoice ? "停止语音输入" : "语音输入直修指令"}
                      className={`absolute right-1.5 flex h-7 w-7 cursor-pointer items-center justify-center rounded-[2px] transition-colors ${
                        listeningVoice
                          ? "text-[var(--accent-red)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <MicIcon size={15} />
                    </button>
                  ) : null}
                </div>
                <button
                  type="submit"
                  disabled={surgicalBusy || !surgicalText.trim()}
                  className="h-9 shrink-0 cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--accent-amber)] disabled:cursor-not-allowed disabled:opacity-45"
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
