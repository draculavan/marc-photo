import { useEffect, useRef, useState, type PointerEvent } from "react";
import type {
  DirectorProposal,
  ReferenceRole,
  RenderTier,
  TweakPillId,
} from "../../shared/contracts";
import {
  isAbortError,
  isUnauthorizedError,
  planDirectorStream,
  renderDirectorStream,
  type RenderResult,
} from "../api/client";
import { aspectRatioToCss } from "../lib/aspect";
import { formatExifBarLines } from "../lib/exif";
import {
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { acquireWakeLock, releaseWakeLock } from "../lib/share";
import { triggerTactileTick } from "../lib/tactile";
import type { ProofTilesMap } from "./ContactSheetV2";
import {
  RotaryKnob,
  ShutterApertureSpinner,
  ViewfinderHousing,
} from "./HardwareBezel";
import {
  ApertureIcon,
  ArrowLeftIcon,
  CheckIcon,
  CloseIcon,
  MicIcon,
} from "./Icons";
import { TelemetryBar, type TelemetryStageData } from "./TelemetryBar";

const TWEAK_PILLS: ReadonlyArray<{
  id: Exclude<TweakPillId, "borrow_element">;
  label: string;
}> = [
  { id: "deeper_shadows", label: "暗部更沉" },
  { id: "softer_highlights", label: "亮部更柔" },
  { id: "finer_grain", label: "颗粒更细" },
  { id: "lock_framing", label: "锁死原构图" },
];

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

export interface ProofBenchV3Props {
  master: PreparedMasterImage;
  referenceImage?: PreparedReferenceImage | null;
  referenceRole?: ReferenceRole;
  proposals: DirectorProposal[];
  initialSlot: 1 | 2 | 3;
  proofTiles?: ProofTilesMap;
  singleProofUrl?: string;
  onBackToContactSheet?: () => void;
  onBackToMaster?: () => void;
  onMasterPrinted: (payload: {
    result: RenderResult;
    proposal: DirectorProposal;
  }) => void;
}

export function ProofBenchV3({
  master,
  referenceImage = null,
  referenceRole = "tone_color",
  proposals,
  initialSlot,
  proofTiles,
  singleProofUrl,
  onBackToContactSheet,
  onBackToMaster,
  onMasterPrinted,
}: ProofBenchV3Props) {
  const isSingleProposal = proposals.length === 1;
  const initialIndex = Math.max(
    0,
    proposals.findIndex((p) => p.slot === initialSlot)
  );

  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const [showingRaw, setShowingRaw] = useState(false);
  const [selectedPills, setSelectedPills] = useState<
    Array<Exclude<TweakPillId, "borrow_element">>
  >([]);
  const [borrowPickerOpen, setBorrowPickerOpen] = useState(false);
  const [borrowedSlot, setBorrowedSlot] = useState<1 | 2 | 3 | null>(null);
  const [userInstruction, setUserInstruction] = useState("");
  const [tier, setTier] = useState<RenderTier>("2K");
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [printNotice, setPrintNotice] = useState<string | null>(null);
  const [listeningVoice, setListeningVoice] = useState(false);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [telemetry, setTelemetry] = useState<TelemetryStageData>({
    uploadLoadedBytes: 0,
    uploadTotalBytes: 0,
    uploadDone: false,
    directorPhase: "idle",
    directorElapsedMs: 0,
    renderPhase: "idle",
    renderElapsedMs: 0,
    renderBytesReceived: 0,
  });

  const directorStartRef = useRef<number>(0);
  const renderStartRef = useRef<number>(0);
  const printAbortRef = useRef<AbortController | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const gestureRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  const speechSupported = getSpeechRecognitionCtor() !== null;
  const safeIndex = Math.min(activeIndex, Math.max(0, proposals.length - 1));
  const activeProposal = proposals[safeIndex];

  const activeTile = activeProposal ? proofTiles?.[activeProposal.slot] : undefined;
  const currentProofUrl = isSingleProposal
    ? singleProofUrl ?? activeTile?.objectUrl
    : activeTile?.objectUrl;

  const siblingProposals = isSingleProposal
    ? []
    : proposals.filter((p) => p.slot !== activeProposal?.slot);

  const borrowedProposal =
    !isSingleProposal && borrowedSlot !== null
      ? proposals.find(
          (p) => p.slot === borrowedSlot && p.slot !== activeProposal?.slot
        )
      : undefined;

  useEffect(() => {
    if (!printing) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => {
      window.clearInterval(timer);
    };
  }, [printing]);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
      }
      printAbortRef.current?.abort();
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore speech stop error on unmount
      }
    };
  }, []);

  function clearHoldTimer() {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }

  function stepIndex(delta: -1 | 1) {
    if (proposals.length <= 1) return;
    triggerTactileTick();
    setActiveIndex((prev) => {
      const next = (prev + delta + proposals.length) % proposals.length;
      const nextProposal = proposals[next];
      if (nextProposal && nextProposal.slot === borrowedSlot) {
        setBorrowedSlot(null);
      }
      return next;
    });
  }

  function handleStagePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    clearHoldTimer();
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
    };

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore synthetic pointer events
    }

    const delayMs = proposals.length > 1 ? 110 : 40;
    holdTimerRef.current = window.setTimeout(() => {
      if (!gestureRef.current.moved) {
        setShowingRaw(true);
      }
    }, delayMs);
  }

  function handleStagePointerMove(event: PointerEvent<HTMLDivElement>) {
    const g = gestureRef.current;
    if (g.pointerId !== event.pointerId) return;

    g.lastX = event.clientX;
    g.lastY = event.clientY;
    const dx = event.clientX - g.startX;
    const dy = event.clientY - g.startY;
    if (!g.moved && Math.hypot(dx, dy) > 10) {
      g.moved = true;
      clearHoldTimer();
      setShowingRaw(false);
    }
  }

  function handleStagePointerEnd(event: PointerEvent<HTMLDivElement>) {
    const g = gestureRef.current;
    if (g.pointerId !== event.pointerId) return;

    clearHoldTimer();
    const wasShowingRaw = showingRaw;
    setShowingRaw(false);

    const dx = g.lastX - g.startX;
    const dy = g.lastY - g.startY;
    g.pointerId = null;

    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore release failure
    }

    if (
      !wasShowingRaw &&
      proposals.length > 1 &&
      Math.abs(dx) >= 36 &&
      Math.abs(dx) > Math.abs(dy) * 1.2
    ) {
      stepIndex(dx < 0 ? 1 : -1);
    }
  }

  function toggleTweakPill(id: Exclude<TweakPillId, "borrow_element">) {
    triggerTactileTick();
    setSelectedPills((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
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
          setUserInstruction((prev) =>
            prev ? `${prev} ${transcript}` : transcript
          );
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

  function handleAbortPrint() {
    triggerTactileTick();
    printAbortRef.current?.abort();
    setPrinting(false);
    setPrintNotice("已中止母版冲印");
  }

  async function handlePrintMaster() {
    if (!activeProposal || printing) return;

    triggerTactileTick();
    printAbortRef.current?.abort();
    const controller = new AbortController();
    printAbortRef.current = controller;

    const refHint = tier === "4K" ? "参考 22–38s" : "参考 14–24s";
    const startMs = Date.now();
    directorStartRef.current = startMs;
    renderStartRef.current = startMs;
    setNowMs(startMs);
    setPrinting(true);
    setPrintError(null);
    setPrintNotice(null);

    const effectivePills: TweakPillId[] = [...selectedPills];
    if (borrowedProposal) {
      effectivePills.push("borrow_element");
    }
    const trimmedInstruction = userInstruction.trim();
    const hasRefinements =
      effectivePills.length > 0 ||
      Boolean(borrowedProposal) ||
      trimmedInstruction.length > 0;

    setTelemetry({
      uploadLoadedBytes: 0,
      uploadTotalBytes: 0,
      uploadDone: false,
      directorPhase: hasRefinements ? "active" : "skipped",
      directorElapsedMs: 0,
      renderPhase: "idle",
      renderElapsedMs: 0,
      renderBytesReceived: 0,
      renderReferenceHint: refHint,
    });

    const wakeLock = await acquireWakeLock();
    let directorStart = startMs;
    let renderStart = startMs;

    try {
      let targetProposal = activeProposal;

      if (hasRefinements) {
        directorStart = Date.now();
        directorStartRef.current = directorStart;
        const planRes = await planDirectorStream(
          {
            mode: "refine",
            aspectRatio: master.aspectRatio,
            image1PreviewBase64: master.previewBase64,
            image1MimeType: master.mimeType,
            baseProposal: activeProposal,
            tweakPills: effectivePills.length > 0 ? effectivePills : undefined,
            borrowedProposal,
            userInstruction: trimmedInstruction || undefined,
            ...(referenceImage
              ? {
                  image2PreviewBase64: referenceImage.previewBase64,
                  image2MimeType: referenceImage.mimeType,
                  image2Role: referenceRole,
                }
              : {}),
          },
          {
            onUploadProgress: (loaded, total, done) => {
              if (controller.signal.aborted) return;
              setTelemetry((prev) => ({
                ...prev,
                uploadLoadedBytes: loaded,
                uploadTotalBytes: total,
                uploadDone: done,
                directorElapsedMs: Date.now() - directorStart,
              }));
            },
            onHeartbeat: (elapsedMs) => {
              if (controller.signal.aborted) return;
              setTelemetry((prev) => ({
                ...prev,
                directorElapsedMs: Math.max(prev.directorElapsedMs, elapsedMs),
              }));
            },
          },
          controller.signal
        );

        if (controller.signal.aborted) return;
        if (planRes.proposals[0]) {
          targetProposal = planRes.proposals[0];
        }
        setTelemetry((prev) => ({
          ...prev,
          directorPhase: "done",
          directorElapsedMs: Date.now() - directorStart,
        }));
      }

      renderStart = Date.now();
      renderStartRef.current = renderStart;
      setTelemetry((prev) => ({
        ...prev,
        uploadLoadedBytes: 0,
        uploadTotalBytes: 0,
        uploadDone: false,
        renderPhase: "active",
        renderElapsedMs: 0,
        renderBytesReceived: 0,
      }));

      // Master Origin Rule: ALWAYS target turn-0 Image 1 (`master.workingBase64`)
      const result = await renderDirectorStream(
        {
          compiledPrompt: targetProposal.compiledPrompt,
          aspectRatio: master.aspectRatio,
          tier,
          image1Base64: master.workingBase64,
          image1MimeType: master.mimeType,
          ...(referenceImage
            ? {
                image2Base64: referenceImage.workingBase64,
                image2MimeType: referenceImage.mimeType,
              }
            : {}),
        },
        {
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: loaded,
              uploadTotalBytes: total,
              uploadDone: done,
              renderElapsedMs: Date.now() - renderStart,
            }));
          },
          onProgress: (ev) => {
            if (controller.signal.aborted) return;
            setTelemetry((prev) => ({
              ...prev,
              renderPhase: ev.phase === "streaming" ? "streaming" : "active",
              renderElapsedMs: Math.max(ev.elapsedMs, Date.now() - renderStart),
              renderBytesReceived: Math.max(
                prev.renderBytesReceived,
                ev.bytesReceived
              ),
            }));
          },
        },
        controller.signal
      );

      if (controller.signal.aborted) {
        revokeObjectUrlSafe(result.objectUrl);
        return;
      }

      triggerTactileTick();
      onMasterPrinted({ result, proposal: targetProposal });
    } catch (err) {
      if (
        controller.signal.aborted ||
        isAbortError(err) ||
        isUnauthorizedError(err)
      ) {
        return;
      }
      setPrintError(
        err instanceof Error && err.message
          ? err.message
          : "母版冲印失败，请重试"
      );
    } finally {
      setPrinting(false);
      await releaseWakeLock(wakeLock);
    }
  }

  if (!activeProposal) {
    return null;
  }

  const slotLabel = `0${activeProposal.slot}`;
  const exifLines = formatExifBarLines(master.exif, master.aspectRatio);
  const liveTelemetry: TelemetryStageData = {
    ...telemetry,
    directorElapsedMs:
      telemetry.directorPhase === "active"
        ? Math.max(telemetry.directorElapsedMs, nowMs - directorStartRef.current)
        : telemetry.directorElapsedMs,
    renderElapsedMs:
      telemetry.renderPhase === "active" || telemetry.renderPhase === "streaming"
        ? Math.max(telemetry.renderElapsedMs, nowMs - renderStartRef.current)
        : telemetry.renderElapsedMs,
  };

  return (
    <main className="darkroom-shell h-[100dvh] w-full overflow-hidden">
      {/* Top Anodized Header with Brass Nameplate */}
      <header className="leica-deck flex shrink-0 items-center justify-between gap-2 border-b border-[#25252C] px-3 py-2">
        {!isSingleProposal && onBackToContactSheet ? (
          <button
            type="button"
            onClick={onBackToContactSheet}
            disabled={printing}
            className="leica-btn flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-2.5 text-[11.5px] text-[var(--ink-primary)] disabled:opacity-50"
          >
            <ArrowLeftIcon size={13} />
            <span>四宫格</span>
          </button>
        ) : isSingleProposal && onBackToMaster ? (
          <button
            type="button"
            onClick={onBackToMaster}
            disabled={printing}
            className="leica-btn flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-2.5 text-[11.5px] text-[var(--ink-primary)] disabled:opacity-50"
          >
            <ArrowLeftIcon size={13} />
            <span>返回成片</span>
          </button>
        ) : (
          <span className="font-optic rounded-[4px] border border-[#303038] bg-[#16161B] px-2 py-1 text-[10.5px] tracking-[0.1em] text-[var(--accent-amber)]">
            V3 · 细审台
          </span>
        )}

        {/* Solid Brass Engraved Nameplate */}
        <div className="leica-brass-plate flex min-w-0 items-center gap-1.5 rounded-[4px] px-2.5 py-1">
          <span aria-hidden="true" className="h-1 w-1 shrink-0 rounded-full bg-[#3A290D]/70" />
          <span className="font-optic shrink-0 text-[11px] font-bold tracking-[0.06em]">
            {slotLabel}
          </span>
          <span className="opacity-60">·</span>
          <span className="truncate text-[11.5px] font-semibold">
            {activeProposal.label}
          </span>
          <span aria-hidden="true" className="h-1 w-1 shrink-0 rounded-full bg-[#3A290D]/70" />
        </div>

        {/* Sibling Stepper */}
        {!isSingleProposal ? (
          <div className="leica-oled flex h-8 shrink-0 items-center gap-0.5 rounded-[5px] px-1">
            <button
              type="button"
              onClick={() => stepIndex(-1)}
              disabled={printing}
              aria-label="上一张小样"
              className="font-optic flex h-6 w-6 cursor-pointer items-center justify-center rounded-[3px] text-[12px] text-[var(--ink-primary)] hover:text-[var(--accent-amber)] disabled:opacity-45"
            >
              &lt;
            </button>
            <span className="font-optic px-1 text-[10.5px] text-[var(--ink-muted)]">
              {safeIndex + 1}/{proposals.length}
            </span>
            <button
              type="button"
              onClick={() => stepIndex(1)}
              disabled={printing}
              aria-label="下一张小样"
              className="font-optic flex h-6 w-6 cursor-pointer items-center justify-center rounded-[3px] text-[12px] text-[var(--ink-primary)] hover:text-[var(--accent-amber)] disabled:opacity-45"
            >
              &gt;
            </button>
          </div>
        ) : (
          <span className="font-optic shrink-0 text-[10px] tracking-[0.08em] text-[var(--ink-muted)]">
            00 RAW BASE
          </span>
        )}
      </header>

      {/* Thin Engraved EXIF Strip */}
      <div className="shrink-0 px-3 pt-1.5">
        <div className="leica-oled space-y-0.5 rounded-[4px] px-2.5 py-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-optic truncate text-[10px] text-[var(--accent-amber)]/90">
              {exifLines.primary}
            </span>
            <span className="font-optic shrink-0 rounded-[2px] border border-[var(--accent-amber)]/50 bg-[#1B160D] px-1 text-[9.5px] text-[var(--accent-amber)]">
              {master.aspectRatio}
            </span>
          </div>
          {exifLines.secondary ? (
            <div className="font-optic flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[9.5px] leading-tight text-[var(--ink-muted)]">
              {exifLines.secondary
                .split(" · ")
                .filter((part) => part !== master.aspectRatio)
                .map((part, idx) => (
                  <span key={`${part}-${idx}`} className="whitespace-nowrap">
                    {idx > 0 ? "· " : ""}
                    {part}
                  </span>
                ))}
            </div>
          ) : null}
        </div>
      </div>

      {/* Inspection Stage inside Stepped Metal Viewfinder */}
      <section
        aria-label="小样细审与原片对照舞台"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onContextMenu={(e) => e.preventDefault()}
        className="relative flex min-h-0 flex-1 touch-none select-none flex-col px-3 py-2"
      >
        <ViewfinderHousing>
          {currentProofUrl ? (
            <div className="relative flex max-h-full max-w-full items-center justify-center">
              <img
                src={currentProofUrl}
                alt={`${slotLabel} ${activeProposal.label} 小样预览`}
                draggable={false}
                style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
                className={`block max-h-full max-w-full rounded-[2px] border border-[#2B2B33] bg-[#0B0B0E] object-contain transition-opacity duration-75 [-webkit-touch-callout:none] ${
                  showingRaw ? "opacity-0" : "opacity-100"
                }`}
              />

              <img
                src={master.workingObjectUrl}
                alt="00 RAW 原始底片对照"
                draggable={false}
                style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
                className={`pointer-events-none absolute inset-0 h-full w-full rounded-[2px] border border-[var(--accent-amber)]/75 bg-[#0B0B0E] object-contain transition-opacity duration-75 [-webkit-touch-callout:none] ${
                  showingRaw ? "opacity-100" : "opacity-0"
                }`}
              />

              {showingRaw ? (
                <span className="font-optic pointer-events-none absolute left-2 top-2 rounded-[3px] border border-[var(--accent-amber)] bg-[#09090B]/92 px-2 py-0.5 text-[10px] tracking-[0.08em] text-[var(--accent-amber)]">
                  00 RAW · 原片
                </span>
              ) : null}

              <span className="font-optic pointer-events-none absolute bottom-2 right-2 rounded-[3px] border border-[#2F2F37] bg-[#09090B]/82 px-2 py-0.5 text-[9.5px] tracking-[0.04em] text-[var(--ink-primary)] backdrop-blur-xs">
                按住看 00 RAW{!isSingleProposal ? " · 左右滑切格" : ""}
              </span>
            </div>
          ) : (
            <div className="leica-oled flex flex-col items-center gap-2 rounded-[6px] px-6 py-8 text-center">
              <ApertureIcon
                size={22}
                className={
                  activeTile?.status === "error"
                    ? "text-[var(--accent-red)]"
                    : "animate-spin text-[var(--accent-amber)]"
                }
              />
              <p className="text-[12.5px] text-[var(--ink-primary)]">
                {activeTile?.status === "error"
                  ? activeTile.errorMessage ?? "该格小样显影失败，请返回四宫格重洗"
                  : "该格 1K 小样仍在显影中…"}
              </p>
            </div>
          )}
        </ViewfinderHousing>

        {/* Printing Anti-Blackbox Telemetry Overlay */}
        {printing ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[#09090B]/86 px-5 text-center backdrop-blur-xs"
          >
            <ShutterApertureSpinner size={64} />
            <p className="font-optic text-[11px] tracking-[0.18em] text-[var(--accent-amber)] uppercase">
              DARKROOM PRINTING · {tier} · 00 RAW ORIGIN
            </p>
            <div className="w-full max-w-[360px]">
              <TelemetryBar
                data={liveTelemetry}
                active={true}
                onAbort={handleAbortPrint}
              />
            </div>
          </div>
        ) : null}
      </section>

      {/* Bottom Tweak & Circular Ruby Shutter Console */}
      <section
        aria-label="暗房微调与母版冲印台"
        className="leica-deck shrink-0 space-y-2 border-t border-[#25252C] px-3 pb-3 pt-2"
      >
        {printError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--accent-red)]/55 bg-[var(--accent-red)]/12 px-2.5 py-1.5 text-[11.5px] text-[var(--ink-primary)]"
          >
            <span className="truncate">{printError}</span>
            <button
              type="button"
              onClick={() => setPrintError(null)}
              aria-label="关闭错误提示"
              className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        {printNotice ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--accent-amber)]/40 bg-[#1B160D] px-2.5 py-1 text-[11.5px] text-[var(--accent-amber)]"
          >
            <span className="truncate">{printNotice}</span>
            <button
              type="button"
              onClick={() => setPrintNotice(null)}
              aria-label="关闭提示"
              className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        {/* Row 1: Quick-Tweak Pills */}
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto py-0.5">
          {TWEAK_PILLS.map((pill) => {
            const active = selectedPills.includes(pill.id);
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                disabled={printing}
                onClick={() => toggleTweakPill(pill.id)}
                className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-[11.5px] transition-colors disabled:opacity-50 ${
                  active
                    ? "leica-btn-brass font-medium"
                    : "leica-btn text-[var(--ink-primary)]"
                }`}
              >
                {active ? <CheckIcon size={12} /> : null}
                <span>{pill.label}</span>
              </button>
            );
          })}

          {!isSingleProposal && siblingProposals.length > 0 ? (
            <button
              type="button"
              aria-expanded={borrowPickerOpen}
              aria-pressed={Boolean(borrowedProposal)}
              disabled={printing}
              onClick={() => {
                triggerTactileTick();
                setBorrowPickerOpen((prev) => !prev);
              }}
              className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 text-[11.5px] transition-colors disabled:opacity-50 ${
                borrowedProposal ? "leica-btn-brass font-medium" : "leica-btn text-[var(--ink-primary)]"
              }`}
            >
              <span>
                {borrowedProposal
                  ? `借 0${borrowedProposal.slot}·${borrowedProposal.label}`
                  : "+ 借其他格元素"}
              </span>
            </button>
          ) : null}
        </div>

        {/* Inline Sibling Picker */}
        {!isSingleProposal && borrowPickerOpen ? (
          <div
            role="region"
            aria-label="选择要借用元素的小样格"
            className="leica-oled flex flex-wrap items-center gap-1.5 rounded-[5px] px-2.5 py-1.5"
          >
            <span className="font-optic text-[10px] tracking-[0.06em] text-[var(--ink-muted)]">
              借用格：
            </span>
            {siblingProposals.map((sib) => {
              const selected = borrowedSlot === sib.slot;
              return (
                <button
                  key={sib.slot}
                  type="button"
                  onClick={() => {
                    triggerTactileTick();
                    setBorrowedSlot((prev) =>
                      prev === sib.slot ? null : sib.slot
                    );
                    setBorrowPickerOpen(false);
                  }}
                  className={`cursor-pointer rounded-[4px] px-2 py-1 text-[11px] transition-colors ${
                    selected ? "leica-btn-brass" : "leica-btn text-[var(--ink-primary)]"
                  }`}
                >
                  0{sib.slot} · {sib.label}
                </button>
              );
            })}
            {borrowedSlot !== null ? (
              <button
                type="button"
                onClick={() => {
                  setBorrowedSlot(null);
                  setBorrowPickerOpen(false);
                }}
                className="ml-auto cursor-pointer text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                清除
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Row 2 & 3: Left (Voice/Text + 2K/4K Rotary Lever) + Right (Circular Ruby Shutter) */}
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-2">
            {/* Voice/Text Input */}
            <div className="leica-oled relative flex h-9 items-center rounded-[6px] px-1 transition-colors focus-within:border-[var(--accent-amber)]">
              {speechSupported ? (
                <button
                  type="button"
                  onClick={handleStartVoice}
                  disabled={printing}
                  aria-label={listeningVoice ? "停止语音输入" : "语音输入微调指令"}
                  className={`ml-1 flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[4px] transition-colors ${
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
                  className="ml-2 flex h-7 w-5 shrink-0 items-center justify-center text-[var(--ink-muted)]/55"
                >
                  <MicIcon size={13} />
                </span>
              )}
              <input
                type="text"
                value={userInstruction}
                onChange={(e) => setUserInstruction(e.target.value)}
                disabled={printing}
                placeholder="保留真实肤质与暗部层次…"
                aria-label="一句微调指令"
                className="no-inner-focus h-full min-w-0 flex-1 bg-transparent px-2 text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:outline-none disabled:opacity-55"
              />
            </div>

            {/* Bracketed [ 2K 默认  (Knob)  4K ] Selector */}
            <div
              role="group"
              aria-label="冲印分辨率"
              className="leica-oled inline-flex h-10 items-center gap-1.5 rounded-[6px] px-2"
            >
              <span aria-hidden="true" className="font-optic text-[12px] text-[var(--ink-muted)]">
                [
              </span>
              <button
                type="button"
                aria-pressed={tier === "2K"}
                disabled={printing}
                onClick={() => {
                  triggerTactileTick();
                  setTier("2K");
                }}
                className={`font-optic cursor-pointer rounded-[4px] px-2 py-1 text-[11px] font-medium transition-colors ${
                  tier === "2K"
                    ? "text-[var(--accent-amber)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                2K 默认
              </button>

              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                disabled={printing}
                onClick={() => {
                  triggerTactileTick();
                  setTier((prev) => (prev === "2K" ? "4K" : "2K"));
                }}
                className="flex cursor-pointer items-center justify-center"
              >
                <RotaryKnob turnedRight={tier === "4K"} size={24} />
              </button>

              <button
                type="button"
                aria-pressed={tier === "4K"}
                disabled={printing}
                onClick={() => {
                  triggerTactileTick();
                  setTier("4K");
                }}
                className={`font-optic cursor-pointer rounded-[4px] px-2 py-1 text-[11px] font-medium transition-colors ${
                  tier === "4K"
                    ? "text-[var(--accent-amber)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                4K
              </button>
              <span aria-hidden="true" className="font-optic text-[12px] text-[var(--ink-muted)]">
                ]
              </span>
            </div>
          </div>

          {/* Recessed Circular Ruby Shutter Button */}
          <div className="shrink-0 rounded-full border border-[#2C2C34] bg-[#060608] p-1.5 shadow-[inset_0_2px_8px_rgba(0,0,0,0.92)]">
            <button
              type="button"
              disabled={printing}
              onClick={() => void handlePrintMaster()}
              className="leica-ruby-shutter flex h-[76px] w-[76px] cursor-pointer flex-col items-center justify-center rounded-full px-1 text-center text-[var(--ink-primary)] transition-transform active:scale-[0.97] disabled:cursor-wait disabled:opacity-60"
            >
              <span className="text-[11.5px] font-semibold leading-tight tracking-[0.02em]">
                {printing ? "冲印中…" : "冲印母版"}
              </span>
              <span className="font-optic mt-0.5 text-[10px] text-white/90">
                · {tier === "4K" ? "~28s" : "~18s"}
              </span>
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}
