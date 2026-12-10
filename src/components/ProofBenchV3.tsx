import { useEffect, useRef, useState, type PointerEvent } from "react";
import type {
  DirectorProposal,
  ReferenceRole,
  RenderTier,
  TweakPillId,
} from "../../shared/contracts";
import {
  ensureUploadedAsset,
  isAbortError,
  isUnauthorizedError,
  planDirectorStream,
  preloadUploadedAsset,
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
import { ShutterApertureSpinner } from "./HardwareBezel";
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
  onBackToViewfinder?: () => void;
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
  onBackToViewfinder,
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
    preloadUploadedAsset(master.workingBase64, master.mimeType);
    if (referenceImage) {
      preloadUploadedAsset(referenceImage.workingBase64, referenceImage.mimeType);
    }
  }, [master, referenceImage]);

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
      renderModelLabel: "NB3 显影",
    });

    const wakeLock = await acquireWakeLock();
    let directorStart = startMs;
    let renderStart = startMs;

    try {
      let targetProposal = activeProposal;

      // Kick off (or reuse already-warmed) working master asset upload in parallel with refine plan
      const workingAssetsPromise = Promise.all([
        ensureUploadedAsset(master.workingBase64, master.mimeType, {
          signal: controller.signal,
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: loaded,
              uploadTotalBytes: total,
              uploadDone: done,
            }));
          },
        }).catch(() => undefined),
        referenceImage
          ? ensureUploadedAsset(
              referenceImage.workingBase64,
              referenceImage.mimeType,
              { signal: controller.signal }
            ).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);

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
                uploadLoadedBytes: Math.max(prev.uploadLoadedBytes, loaded),
                uploadTotalBytes: Math.max(prev.uploadTotalBytes, total),
                uploadDone: prev.uploadDone || done,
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

      const [workingImage1AssetId, workingImage2AssetId] =
        await workingAssetsPromise;
      if (controller.signal.aborted) return;

      renderStart = Date.now();
      renderStartRef.current = renderStart;
      setTelemetry((prev) => ({
        ...prev,
        uploadDone: Boolean(workingImage1AssetId),
        renderPhase: "active",
        renderElapsedMs: 0,
        renderBytesReceived: 0,
      }));

      // Master Origin Rule: ALWAYS target turn-0 Image 1 (`master.workingBase64` via cached assetId)
      const result = await renderDirectorStream(
        {
          compiledPrompt: targetProposal.compiledPrompt,
          aspectRatio: master.aspectRatio,
          tier,
          delivery: "binary_result",
          image1AssetId: workingImage1AssetId,
          image1Base64: master.workingBase64,
          image1MimeType: master.mimeType,
          ...(referenceImage
            ? {
                image2AssetId: workingImage2AssetId,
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
              uploadLoadedBytes: Math.max(prev.uploadLoadedBytes, loaded),
              uploadTotalBytes: Math.max(prev.uploadTotalBytes, total),
              uploadDone: prev.uploadDone || done,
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
              ...(ev.fallbackFrom
                ? {
                    fallbackNotice:
                      ev.fallbackReason === "TIMEOUT"
                        ? "NB3超时→自动切备用"
                        : "NB3拥堵→自动切备用",
                  }
                : {}),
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
  const compactExif = master.exif.hasExif
    ? `${exifLines.primary} · ${exifLines.secondary
        .split(" · ")
        .filter((p) => p && p !== master.aspectRatio)
        .slice(0, 3)
        .join(" · ")}`
    : `${master.width}×${master.height} · ${master.aspectRatio}`;

  const backHandler = !isSingleProposal
    ? onBackToContactSheet ?? onBackToViewfinder
    : onBackToMaster ?? onBackToContactSheet ?? onBackToViewfinder;
  const backLabel = "返回";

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
      {/* Single-Row Native Navigation Header */}
      <header className="lt-header grid h-12 shrink-0 grid-cols-[auto_1fr_auto] items-center gap-2 px-3">
        {backHandler ? (
          <button
            type="button"
            onClick={backHandler}
            disabled={printing}
            aria-label="返回上一页"
            className="lt-nav-pill flex h-8 cursor-pointer items-center gap-1 px-3 text-[12.5px] font-medium disabled:opacity-50"
          >
            <ArrowLeftIcon size={14} />
            <span>{backLabel}</span>
          </button>
        ) : (
          <span className="w-16" />
        )}

        <h1 className="truncate text-center text-[14px] font-semibold text-[var(--ink-primary)]">
          {isSingleProposal ? activeProposal.label : `${slotLabel} ${activeProposal.label}`}
        </h1>

        {/* Sibling Stepper */}
        {!isSingleProposal ? (
          <div className="lt-pill flex h-8 shrink-0 items-center gap-0.5 rounded-full px-1">
            <button
              type="button"
              onClick={() => stepIndex(-1)}
              disabled={printing}
              aria-label="上一张小样"
              className="font-optic flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[12px] text-[var(--ink-primary)] hover:text-[var(--accent-amber)] disabled:opacity-45"
            >
              &lt;
            </button>
            <span className="font-optic px-1 text-[11px] text-[var(--ink-muted)]">
              {safeIndex + 1}/{proposals.length}
            </span>
            <button
              type="button"
              onClick={() => stepIndex(1)}
              disabled={printing}
              aria-label="下一张小样"
              className="font-optic flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[12px] text-[var(--ink-primary)] hover:text-[var(--accent-amber)] disabled:opacity-45"
            >
              &gt;
            </button>
          </div>
        ) : (
          <span className="w-16" />
        )}
      </header>

      {/* Full-Bleed Inspection Stage */}
      <section
        aria-label="小样精修与原片对照"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onContextMenu={(e) => e.preventDefault()}
        className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden bg-[#070709] px-2.5 py-2.5"
      >
        {currentProofUrl ? (
          <div className="relative flex max-h-full max-w-full items-center justify-center">
            <img
              src={currentProofUrl}
              alt={`${slotLabel} ${activeProposal.label} 小样预览`}
              draggable={false}
              style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
              className={`block max-h-full max-w-full rounded-[12px] object-contain shadow-[0_18px_46px_rgba(0,0,0,0.85)] transition-opacity duration-75 [-webkit-touch-callout:none] ${
                showingRaw ? "opacity-0" : "opacity-100"
              }`}
            />

            <img
              src={master.workingObjectUrl}
              alt="原始底片对照"
              draggable={false}
              style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
              className={`pointer-events-none absolute inset-0 h-full w-full rounded-[12px] object-contain ring-1 ring-[var(--accent-amber)]/75 transition-opacity duration-75 [-webkit-touch-callout:none] ${
                showingRaw ? "opacity-100" : "opacity-0"
              }`}
            />

            {showingRaw ? (
              <span className="pointer-events-none absolute left-3 top-3 rounded-full border border-[var(--accent-amber)] bg-[#0B0B0D]/85 px-3 py-0.5 text-[11px] font-medium text-[var(--accent-amber)] backdrop-blur-md">
                原片对照
              </span>
            ) : null}

            <span className="lt-glass-chip font-optic pointer-events-none absolute bottom-3 left-1/2 max-w-[92%] -translate-x-1/2 truncate rounded-full px-3 py-1 text-[10.5px] text-[var(--ink-primary)]/90">
              {compactExif} · 按住看原片{!isSingleProposal ? " · 左右滑切换" : ""}
            </span>
          </div>
        ) : (
          <div className="lt-oled flex flex-col items-center gap-2 rounded-[14px] px-6 py-8 text-center">
            <ApertureIcon
              size={24}
              className={
                activeTile?.status === "error"
                  ? "text-[var(--accent-red)]"
                  : "animate-spin text-[var(--accent-amber)]"
              }
            />
            <p className="text-[13px] text-[var(--ink-primary)]">
              {activeTile?.status === "error"
                ? activeTile.errorMessage ?? "该格小样显影失败，请返回接触印相重洗"
                : "该格小样仍在显影中…"}
            </p>
          </div>
        )}

        {/* Printing Anti-Blackbox Telemetry Overlay */}
        {printing ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[#0B0B0D]/88 px-5 text-center backdrop-blur-sm"
          >
            <ShutterApertureSpinner size={60} />
            <p className="font-optic text-[11.5px] tracking-[0.14em] text-[var(--accent-amber)] uppercase">
              DARKROOM PRINTING · {tier} · NB3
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

      {/* Bottom Tweak & Master Print Deck */}
      <section
        aria-label="暗房微调与母版冲印台"
        className="lt-deck shrink-0 space-y-2.5 px-3 pb-3 pt-2.5"
      >
        {printError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--accent-red)]/55 bg-[var(--accent-red)]/12 px-3 py-1.5 text-[11.5px] text-[var(--ink-primary)]"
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
            className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--accent-amber)]/40 bg-[#19150E] px-3 py-1 text-[11.5px] text-[var(--accent-amber)]"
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
                className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3.5 text-[12px] transition-colors disabled:opacity-50 ${
                  active
                    ? "lt-pill-amber font-medium"
                    : "lt-pill text-[var(--ink-primary)]"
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
              className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full px-3.5 text-[12px] transition-colors disabled:opacity-50 ${
                borrowedProposal ? "lt-pill-amber font-medium" : "lt-pill text-[var(--ink-primary)]"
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
            className="lt-oled flex flex-wrap items-center gap-1.5 rounded-[12px] px-3 py-2"
          >
            <span className="text-[11px] text-[var(--ink-muted)]">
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
                  className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] transition-colors ${
                    selected ? "lt-pill-amber" : "lt-pill text-[var(--ink-primary)]"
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

        {/* Row 2: Voice/Text Refine Bar */}
        <div className="lt-oled relative flex h-10 items-center rounded-full px-1.5 transition-colors focus-within:border-[var(--accent-amber)]">
          {speechSupported ? (
            <button
              type="button"
              onClick={handleStartVoice}
              disabled={printing}
              aria-label={listeningVoice ? "停止语音输入" : "语音输入微调指令"}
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
            value={userInstruction}
            onChange={(e) => setUserInstruction(e.target.value)}
            disabled={printing}
            placeholder="保留真实肤质与暗部层次…"
            aria-label="一句微调指令"
            className="no-inner-focus h-full min-w-0 flex-1 bg-transparent px-2 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:outline-none disabled:opacity-55"
          />
        </div>

        {/* Row 3: Compact [2K | 4K] Segmented Switch + Full Crimson Action Bar */}
        <div className="flex items-center gap-2.5">
          <div
            role="group"
            aria-label="冲印分辨率"
            className="lt-oled inline-flex h-11 shrink-0 items-center gap-1 rounded-full p-1"
          >
            <button
              type="button"
              aria-pressed={tier === "2K"}
              disabled={printing}
              onClick={() => {
                triggerTactileTick();
                setTier("2K");
              }}
              className={`font-optic h-9 cursor-pointer rounded-full px-3 text-[12px] font-medium transition-colors ${
                tier === "2K"
                  ? "bg-[var(--accent-amber)]/20 text-[var(--accent-amber)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
            >
              2K
            </button>

            <button
              type="button"
              aria-pressed={tier === "4K"}
              disabled={printing}
              onClick={() => {
                triggerTactileTick();
                setTier("4K");
              }}
              className={`font-optic h-9 cursor-pointer rounded-full px-3 text-[12px] font-medium transition-colors ${
                tier === "4K"
                  ? "bg-[var(--accent-amber)]/20 text-[var(--accent-amber)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
            >
              4K
            </button>
          </div>

          <button
            type="button"
            disabled={printing}
            onClick={() => void handlePrintMaster()}
            className="lt-crimson-cta flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 px-4 text-[14px] font-semibold disabled:cursor-wait disabled:opacity-60"
          >
            <span>{printing ? "正在冲印母版…" : "冲印母版"}</span>
            <span className="font-optic text-[11px] font-normal text-white/80">
              · {tier === "4K" ? "~28s" : "~18s"}
            </span>
          </button>
        </div>
      </section>
    </main>
  );
}
