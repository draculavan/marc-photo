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
  planDirector,
  renderDirector,
  type RenderResult,
} from "../api/client";
import { aspectRatioToCss } from "../lib/aspect";
import {
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { acquireWakeLock, releaseWakeLock } from "../lib/share";
import { triggerTactileTick } from "../lib/tactile";
import type { ProofTilesMap } from "./ContactSheetV2";
import { ApertureIcon, ArrowLeftIcon, CheckIcon, CloseIcon, MicIcon } from "./Icons";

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
  const [printPhaseText, setPrintPhaseText] = useState<string>("");
  const [printError, setPrintError] = useState<string | null>(null);
  const [listeningVoice, setListeningVoice] = useState(false);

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
      // ignore synthetic pointer events without active capture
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

  async function handlePrintMaster() {
    if (!activeProposal || printing) return;

    triggerTactileTick();
    printAbortRef.current?.abort();
    const controller = new AbortController();
    printAbortRef.current = controller;

    setPrinting(true);
    setPrintError(null);

    const wakeLock = await acquireWakeLock();

    try {
      const effectivePills: TweakPillId[] = [...selectedPills];
      if (borrowedProposal) {
        effectivePills.push("borrow_element");
      }

      const trimmedInstruction = userInstruction.trim();
      const hasRefinements =
        effectivePills.length > 0 ||
        Boolean(borrowedProposal) ||
        trimmedInstruction.length > 0;

      let targetProposal = activeProposal;

      if (hasRefinements) {
        setPrintPhaseText("合并微调并重编译导演指令…");
        const planRes = await planDirector(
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
          controller.signal
        );

        if (controller.signal.aborted) return;
        if (planRes.proposals[0]) {
          targetProposal = planRes.proposals[0];
        }
      }

      setPrintPhaseText(`基于 00 RAW 原片冲印 ${tier} 母版…`);

      // Master Origin Rule: ALWAYS target turn-0 Image 1 (`master.workingBase64`)
      const result = await renderDirector(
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
      setPrintPhaseText("");
      await releaseWakeLock(wakeLock);
    }
  }

  if (!activeProposal) {
    return null;
  }

  const slotLabel = `0${activeProposal.slot}`;

  return (
    <main className="darkroom-shell h-[100dvh] w-full overflow-hidden">
      {/* Top Bar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-void)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {!isSingleProposal && onBackToContactSheet ? (
            <button
              type="button"
              onClick={onBackToContactSheet}
              disabled={printing}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-muted)] disabled:opacity-50"
            >
              <ArrowLeftIcon size={13} />
              <span>← 四宫格</span>
            </button>
          ) : isSingleProposal && onBackToMaster ? (
            <button
              type="button"
              onClick={onBackToMaster}
              disabled={printing}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-muted)] disabled:opacity-50"
            >
              <ArrowLeftIcon size={13} />
              <span>返回成片</span>
            </button>
          ) : (
            <span className="font-optic rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] tracking-[0.1em] text-[var(--accent-amber)]">
              V3 · 细审台
            </span>
          )}

          <div className="flex min-w-0 items-center gap-1.5">
            <span className="font-optic shrink-0 text-[11px] font-medium tracking-[0.1em] text-[var(--accent-amber)]">
              {slotLabel}
            </span>
            <span className="truncate text-[12.5px] font-medium text-[var(--ink-primary)]">
              {activeProposal.label}
            </span>
          </div>
        </div>

        {/* Sibling Navigation (< / >) when 3 proposals exist */}
        {!isSingleProposal ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => stepIndex(-1)}
              disabled={printing}
              aria-label="上一张小样"
              className="font-optic flex h-8 w-8 cursor-pointer items-center justify-center rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[13px] text-[var(--ink-primary)] hover:border-[var(--accent-amber)] disabled:opacity-45"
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
              className="font-optic flex h-8 w-8 cursor-pointer items-center justify-center rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[13px] text-[var(--ink-primary)] hover:border-[var(--accent-amber)] disabled:opacity-45"
            >
              &gt;
            </button>
          </div>
        ) : (
          <span className="font-optic shrink-0 text-[10.5px] tracking-[0.08em] text-[var(--ink-muted)]">
            BASE · 00 RAW
          </span>
        )}
      </header>

      {/* Fullscreen Inspection Stage (Press-and-Hold -> 00 RAW, Swipe -> Sibling) */}
      <section
        aria-label="小样细审与原片对照舞台"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onContextMenu={(e) => e.preventDefault()}
        className="relative min-h-0 flex-1 touch-none select-none bg-[var(--bg-void)]"
      >
        <div className="absolute inset-2.5 flex items-center justify-center">
          {currentProofUrl ? (
            <div className="relative flex max-h-full max-w-full items-center justify-center">
              {/* Proof layer */}
              <img
                src={currentProofUrl}
                alt={`${slotLabel} ${activeProposal.label} 小样预览`}
                draggable={false}
                style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
                className={`block max-h-full max-w-full rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] object-contain transition-opacity duration-75 [-webkit-touch-callout:none] ${
                  showingRaw ? "opacity-0" : "opacity-100"
                }`}
              />

              {/* Turn-0 00 RAW flash layer stacked pixel-aligned */}
              <img
                src={master.workingObjectUrl}
                alt="00 RAW 原始底片对照"
                draggable={false}
                style={{ aspectRatio: aspectRatioToCss(master.aspectRatio) }}
                className={`pointer-events-none absolute inset-0 h-full w-full rounded-[2px] border border-[var(--accent-amber)]/65 bg-[var(--bg-surface)] object-contain transition-opacity duration-75 [-webkit-touch-callout:none] ${
                  showingRaw ? "opacity-100" : "opacity-0"
                }`}
              />

              {/* Top-left RAW vs Proof indicator */}
              <span
                className={`font-optic pointer-events-none absolute left-2 top-2 rounded-[2px] px-2 py-0.5 text-[10.5px] tracking-[0.1em] backdrop-blur-xs ${
                  showingRaw
                    ? "border border-[var(--accent-amber)] bg-[#0B0B0C]/90 text-[var(--accent-amber)]"
                    : "bg-[#0B0B0C]/75 text-[var(--ink-primary)]"
                }`}
              >
                {showingRaw ? "00 RAW · 原片" : `${slotLabel} · ${activeProposal.label}`}
              </span>

              {/* Subtle bottom hint */}
              <span className="font-optic pointer-events-none absolute bottom-2 right-2 rounded-[2px] bg-[#0B0B0C]/70 px-1.5 py-0.5 text-[10px] tracking-[0.06em] text-[var(--ink-muted)] backdrop-blur-xs">
                按住看 00 RAW{!isSingleProposal ? " · 左右滑切格" : ""}
              </span>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-6 py-8 text-center">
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
        </div>

        {/* Printing Overlay Indicator */}
        {printing ? (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#0B0B0C]/78 px-6 text-center backdrop-blur-xs"
          >
            <ApertureIcon
              size={28}
              className="animate-spin text-[var(--accent-amber)]"
            />
            <p className="font-optic text-[11px] tracking-[0.16em] text-[var(--accent-amber)] uppercase">
              DARKROOM PRINTING · {tier}
            </p>
            <p className="text-[13px] text-[var(--ink-primary)]">
              {printPhaseText || `正在冲印 ${tier} 母版…`}
            </p>
          </div>
        ) : null}
      </section>

      {/* Bottom Tweak & Print Console */}
      <section
        aria-label="暗房微调与母版冲印台"
        className="shrink-0 space-y-2.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 pb-3.5 pt-2.5"
      >
        {printError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-[2px] border border-[var(--accent-red)]/50 bg-[var(--accent-red)]/10 px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)]"
          >
            <span className="truncate">{printError}</span>
            <button
              type="button"
              onClick={() => setPrintError(null)}
              aria-label="关闭错误提示"
              className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={14} />
            </button>
          </div>
        ) : null}

        {/* Quick-Tweak Pills */}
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
                className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] border px-2.5 text-[11.5px] transition-colors disabled:opacity-50 ${
                  active
                    ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--ink-primary)] hover:border-[var(--ink-muted)]"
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
              className={`flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] border px-2.5 text-[11.5px] transition-colors disabled:opacity-50 ${
                borrowedProposal
                  ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                  : "border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-primary)] hover:border-[var(--accent-amber)]/65"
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

        {/* Inline Sibling Picker for "+ 借其他格元素" */}
        {!isSingleProposal && borrowPickerOpen ? (
          <div
            role="region"
            aria-label="选择要借用元素的小样格"
            className="flex flex-wrap items-center gap-1.5 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-2.5 py-2"
          >
            <span className="font-optic text-[10.5px] tracking-[0.06em] text-[var(--ink-muted)]">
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
                  className={`cursor-pointer rounded-[2px] border px-2 py-1 text-[11px] transition-colors ${
                    selected
                      ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--ink-primary)] hover:border-[var(--accent-amber)]/65"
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

        {/* One-Sentence / Voice Input */}
        <div className="relative flex items-center">
          <input
            type="text"
            value={userInstruction}
            onChange={(e) => setUserInstruction(e.target.value)}
            disabled={printing}
            placeholder="一句暗房微调（支持键盘听写，如：肤色保留、背景压暗）"
            aria-label="一句微调指令"
            className={`h-9 w-full rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] pl-3 text-[12.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/70 focus:border-[var(--accent-amber)] focus:outline-none disabled:opacity-55 ${
              speechSupported ? "pr-9" : "pr-3"
            }`}
          />
          {speechSupported ? (
            <button
              type="button"
              onClick={handleStartVoice}
              disabled={printing}
              aria-label={listeningVoice ? "停止语音输入" : "语音输入微调指令"}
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

        {/* [2K 默认 / 4K] Selector + Print Master CTA */}
        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="冲印分辨率"
            className="flex h-11 shrink-0 items-center rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={tier === "2K"}
              disabled={printing}
              onClick={() => {
                triggerTactileTick();
                setTier("2K");
              }}
              className={`font-optic h-full cursor-pointer rounded-[2px] px-2.5 text-[11.5px] tracking-[0.04em] transition-colors ${
                tier === "2K"
                  ? "bg-[var(--bg-elevated)] font-medium text-[var(--accent-amber)]"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
            >
              2K 默认
            </button>
            <button
              type="button"
              aria-pressed={tier === "4K"}
              disabled={printing}
              onClick={() => {
                triggerTactileTick();
                setTier("4K");
              }}
              className={`font-optic h-full cursor-pointer rounded-[2px] px-2.5 text-[11.5px] tracking-[0.04em] transition-colors ${
                tier === "4K"
                  ? "bg-[var(--bg-elevated)] font-medium text-[var(--accent-amber)]"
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
            className="flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-[2px] bg-[var(--accent-red)] px-4 text-[14px] font-medium tracking-[0.05em] text-[var(--ink-primary)] shadow-[0_8px_24px_rgba(226,35,26,0.28)] transition-opacity hover:opacity-92 active:opacity-85 disabled:cursor-wait disabled:opacity-60"
          >
            <span>{printing ? "正在冲印母版…" : "冲印母版"}</span>
          </button>
        </div>
      </section>
    </main>
  );
}
