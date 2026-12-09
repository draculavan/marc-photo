import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent,
} from "react";
import type {
  AspectRatio,
  DirectorProposal,
  RenderTier,
} from "../../shared/contracts";
import { ApiError, mutateRecipe } from "../api/client";
import { aspectRatioToCss } from "../lib/aspect";
import { exportMasterWithExif, type ExifMetadata } from "../lib/exif";
import { shareOrDownloadMaster } from "../lib/share";
import { triggerTactileTick } from "../lib/tactile";
import {
  CheckIcon,
  CloseIcon,
  FilmRollIcon,
  LockIcon,
  SplitCurtainIcon,
  StarIcon,
} from "./Icons";

export interface MasterInspectV4Props {
  masterUrl: string;
  masterBlob: Blob;
  tier: RenderTier;
  aspectRatio: AspectRatio;
  rawUrl: string | null;
  exif?: ExifMetadata;
  proposal?: DirectorProposal | null;
  canContinueRefine: boolean;
  onContinueRefine: () => void;
  onNextPhoto: () => void;
  onLockDarkroom: () => void;
  onOpenDrawer?: (initialTab?: "recipes" | "history") => void;
}

interface PanOffset {
  x: number;
  y: number;
}

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const HOLD_DELAY_MS = 140;
const MOVE_CANCEL_PX = 8;
const DOUBLE_TAP_MS = 280;
const DOUBLE_TAP_DIST_PX = 28;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function buildExportFilename(tier: RenderTier, exif?: ExifMetadata): string {
  const rawDate = exif?.dateTimeOriginal?.replace(/[: ]/g, "").slice(0, 15);
  const suffix = rawDate && /^\d{8}/.test(rawDate) ? rawDate : String(Date.now());
  return `marcphoto_${tier.toLowerCase()}_${suffix}.jpg`;
}

export function MasterInspectV4({
  masterUrl,
  masterBlob,
  tier,
  aspectRatio,
  rawUrl,
  exif,
  proposal = null,
  canContinueRefine,
  onContinueRefine,
  onNextPhoto,
  onLockDarkroom,
  onOpenDrawer,
}: MasterInspectV4Props) {
  const splitSwitchId = useId();

  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [flashingRaw, setFlashingRaw] = useState(false);
  const [isSplitMode, setIsSplitMode] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);

  const [recipeFormOpen, setRecipeFormOpen] = useState(false);
  const [recipeName, setRecipeName] = useState("");
  const [savingRecipe, setSavingRecipe] = useState(false);
  const [recipeNotice, setRecipeNotice] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<{
    kind: "success" | "muted" | "error";
    text: string;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);

  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const panRef = useRef(pan);
  panRef.current = pan;
  const flashingRawRef = useRef(flashingRaw);
  flashingRawRef.current = flashingRaw;
  const isSplitModeRef = useRef(isSplitMode);
  isSplitModeRef.current = isSplitMode;

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    initialDist: number;
    initialScale: number;
    initialPan: PanOffset;
    startMidX: number;
    startMidY: number;
  } | null>(null);
  const singleGestureRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    moved: false,
  });
  const holdTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  function clearHoldTimer() {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }

  function clampPanForScale(nextX: number, nextY: number, targetScale: number): PanOffset {
    if (targetScale <= 1.001) {
      return { x: 0, y: 0 };
    }
    const frame = frameRef.current;
    if (!frame) {
      return { x: 0, y: 0 };
    }
    const maxPanX = Math.max(0, (frame.offsetWidth * (targetScale - 1)) / 2);
    const maxPanY = Math.max(0, (frame.offsetHeight * (targetScale - 1)) / 2);
    return {
      x: clamp(nextX, -maxPanX, maxPanX),
      y: clamp(nextY, -maxPanY, maxPanY),
    };
  }

  function applyScaleAndPan(targetScale: number, rawPan: PanOffset) {
    const clampedScale = clamp(targetScale, MIN_SCALE, MAX_SCALE);
    const clampedPan = clampPanForScale(rawPan.x, rawPan.y, clampedScale);
    scaleRef.current = clampedScale;
    panRef.current = clampedPan;
    setScale(clampedScale);
    setPan(clampedPan);
  }

  function updateSplitFromClientX(clientX: number) {
    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = clamp((clientX - rect.left) / rect.width, 0.02, 0.98);
    setSplitRatio(ratio);
  }

  // Reset stage state when master changes (e.g. reopening a roll from D1)
  useEffect(() => {
    clearHoldTimer();
    pointersRef.current.clear();
    pinchRef.current = null;
    singleGestureRef.current.pointerId = null;
    lastTapRef.current = null;
    setScale(1);
    setPan({ x: 0, y: 0 });
    setFlashingRaw(false);
    setIsSplitMode(false);
    setSplitRatio(0.5);
    setRecipeFormOpen(false);
    setRecipeName("");
    setRecipeNotice(null);
    setExportStatus(null);
  }, [masterUrl]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      clearHoldTimer();
    };
  }, []);

  // Non-passive wheel zoom on the inspection stage
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      if (Math.abs(event.deltaY) < 0.01) return;

      const curScale = scaleRef.current;
      const curPan = panRef.current;
      const zoomFactor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
      const nextScale = clamp(curScale * zoomFactor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(nextScale - curScale) < 0.001) return;

      const frame = frameRef.current;
      if (frame && curScale > 0) {
        const rect = frame.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const offsetX = event.clientX - centerX;
        const offsetY = event.clientY - centerY;
        const ratio = nextScale / curScale;
        const nextPan = {
          x: curPan.x - offsetX * (ratio - 1),
          y: curPan.y - offsetY * (ratio - 1),
        };
        applyScaleAndPan(nextScale, nextPan);
      } else {
        applyScaleAndPan(nextScale, curPan);
      }
    }

    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      stageEl.removeEventListener("wheel", handleWheel);
    };
  }, []);

  function toggleQuickZoom(anchorClientX?: number, anchorClientY?: number) {
    triggerTactileTick();
    if (scaleRef.current > 1.05) {
      applyScaleAndPan(1, { x: 0, y: 0 });
      return;
    }

    const frame = frameRef.current;
    if (frame && anchorClientX !== undefined && anchorClientY !== undefined) {
      const rect = frame.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const dx = anchorClientX - centerX;
      const dy = anchorClientY - centerY;
      applyScaleAndPan(MAX_SCALE, {
        x: -dx * (MAX_SCALE - 1),
        y: -dy * (MAX_SCALE - 1),
      });
    } else {
      applyScaleAndPan(MAX_SCALE, { x: 0, y: 0 });
    }
  }

  function handleStagePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;

    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable
    }

    // Multi-touch pinch: cancel press-and-hold timer immediately
    if (pointersRef.current.size > 1) {
      clearHoldTimer();
      setFlashingRaw(false);
      singleGestureRef.current.pointerId = null;

      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchRef.current = {
        initialDist: Math.max(dist, 1),
        initialScale: scaleRef.current,
        initialPan: { ...panRef.current },
        startMidX: (pts[0].x + pts[1].x) / 2,
        startMidY: (pts[0].y + pts[1].y) / 2,
      };
      return;
    }

    // Single pointer in split-curtain mode: horizontal drag moves curtain
    if (isSplitModeRef.current && rawUrl) {
      clearHoldTimer();
      setFlashingRaw(false);
      singleGestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startPanX: panRef.current.x,
        startPanY: panRef.current.y,
        moved: false,
      };
      updateSplitFromClientX(event.clientX);
      return;
    }

    // Default single pointer: arm press-and-hold (canceled on move > 8px or pinch)
    clearHoldTimer();
    singleGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startPanX: panRef.current.x,
      startPanY: panRef.current.y,
      moved: false,
    };

    if (rawUrl) {
      holdTimerRef.current = window.setTimeout(() => {
        if (
          pointersRef.current.size === 1 &&
          !singleGestureRef.current.moved &&
          !isSplitModeRef.current
        ) {
          setFlashingRaw(true);
        }
      }, HOLD_DELAY_MS);
    }
  }

  function handleStagePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });
    }

    // Active pinch zoom
    if (pointersRef.current.size > 1 && pinchRef.current) {
      clearHoldTimer();
      setFlashingRaw(false);
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const nextScale =
        pinchRef.current.initialScale * (dist / pinchRef.current.initialDist);
      const nextPan = {
        x: pinchRef.current.initialPan.x + (midX - pinchRef.current.startMidX),
        y: pinchRef.current.initialPan.y + (midY - pinchRef.current.startMidY),
      };
      applyScaleAndPan(nextScale, nextPan);
      return;
    }

    const g = singleGestureRef.current;
    if (g.pointerId !== event.pointerId) return;

    if (isSplitModeRef.current && rawUrl) {
      if (Math.hypot(event.clientX - g.startX, event.clientY - g.startY) > 2) {
        g.moved = true;
      }
      updateSplitFromClientX(event.clientX);
      return;
    }

    const dx = event.clientX - g.startX;
    const dy = event.clientY - g.startY;
    if (!g.moved && Math.hypot(dx, dy) > MOVE_CANCEL_PX) {
      g.moved = true;
      clearHoldTimer();
      setFlashingRaw(false);
    }

    if (g.moved && scaleRef.current > 1.01) {
      const clamped = clampPanForScale(
        g.startPanX + dx,
        g.startPanY + dy,
        scaleRef.current
      );
      panRef.current = clamped;
      setPan(clamped);
    }
  }

  function handleStagePointerEnd(event: PointerEvent<HTMLDivElement>) {
    pointersRef.current.delete(event.pointerId);

    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release failure
    }

    if (pointersRef.current.size < 2) {
      pinchRef.current = null;
    }

    clearHoldTimer();
    const wasFlashing = flashingRawRef.current;
    setFlashingRaw(false);

    const g = singleGestureRef.current;
    if (g.pointerId !== event.pointerId) return;

    const wasMoved = g.moved;
    g.pointerId = null;

    if (
      !isSplitModeRef.current &&
      !wasMoved &&
      !wasFlashing &&
      event.type === "pointerup"
    ) {
      const now = Date.now();
      const prevTap = lastTapRef.current;
      if (
        prevTap &&
        now - prevTap.time <= DOUBLE_TAP_MS &&
        Math.hypot(event.clientX - prevTap.x, event.clientY - prevTap.y) <=
          DOUBLE_TAP_DIST_PX
      ) {
        lastTapRef.current = null;
        toggleQuickZoom(event.clientX, event.clientY);
      } else {
        lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
      }
    } else {
      lastTapRef.current = null;
    }
  }

  function handleToggleSplitMode(checked: boolean, switchEl: HTMLInputElement) {
    if (!rawUrl) return;
    triggerTactileTick(switchEl);
    clearHoldTimer();
    setFlashingRaw(false);
    setIsSplitMode(checked);
  }

  function handleOpenRecipeForm() {
    if (!proposal || savingRecipe) return;
    triggerTactileTick();
    setRecipeNotice(null);
    setRecipeName((prev) => prev || proposal.label);
    setRecipeFormOpen((prev) => !prev);
  }

  async function handleSaveRecipeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proposal || savingRecipe) return;
    const trimmed = recipeName.trim();
    if (!trimmed) return;

    setSavingRecipe(true);
    setRecipeNotice(null);

    try {
      await mutateRecipe({
        action: "create",
        recipe: {
          name: trimmed,
          label: proposal.label,
          carrier: proposal.carrier,
          genes: proposal.genes,
          compiledPrompt: proposal.compiledPrompt,
        },
      });
      triggerTactileTick();
      setRecipeFormOpen(false);
      setRecipeNotice({ kind: "success", text: `已存为「${trimmed}」` });
    } catch (err) {
      if (err instanceof ApiError && err.code === "RECIPE_LIMIT_REACHED") {
        setRecipeNotice({
          kind: "error",
          text: "云端配方已达 100 个上限，请先在配方盒删除旧配方",
        });
      } else {
        setRecipeNotice({
          kind: "error",
          text:
            err instanceof Error && err.message
              ? err.message
              : "保存配方失败，请重试",
        });
      }
    } finally {
      setSavingRecipe(false);
    }
  }

  async function handleExportMaster() {
    if (exporting) return;
    triggerTactileTick();
    setExporting(true);
    setExportStatus(null);

    try {
      const filename = buildExportFilename(tier, exif);
      const jpegFile = await exportMasterWithExif(masterBlob, exif, filename);
      const method = await shareOrDownloadMaster(jpegFile);
      if (method === "cancelled") {
        setExportStatus({ kind: "muted", text: "已取消" });
      } else {
        setExportStatus({ kind: "success", text: "已保存带 EXIF 原片" });
      }
    } catch (err) {
      setExportStatus({
        kind: "error",
        text:
          err instanceof Error && err.message
            ? err.message
            : "导出失败，请重试",
      });
    } finally {
      setExporting(false);
    }
  }

  const aspectCss = aspectRatioToCss(aspectRatio);
  const splitPercent = `${(splitRatio * 100).toFixed(2)}%`;

  return (
    <main className="darkroom-shell h-[100dvh] w-full overflow-hidden">
      {/* Top Optical Header + Comparison / Recipe Strip */}
      <header className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-void)]">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent-red)]"
            />
            <span className="font-optic shrink-0 text-[11px] font-medium tracking-[0.14em] text-[var(--ink-primary)] uppercase">
              V4 · MASTER
            </span>
            <span className="font-optic shrink-0 rounded-[2px] border border-[var(--accent-amber)]/55 bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--accent-amber)]">
              {tier}
            </span>
            <span className="truncate text-[12px] text-[var(--ink-primary)]">
              {proposal?.label ?? "历史母版"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onOpenDrawer ? (
              <button
                type="button"
                onClick={() => {
                  triggerTactileTick();
                  onOpenDrawer("history");
                }}
                aria-label="胶卷与配方盒"
                title="胶卷与配方盒"
                className="flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--ink-muted)] transition-colors hover:border-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <FilmRollIcon size={14} />
                <span className="hidden sm:inline">配方盒</span>
              </button>
            ) : null}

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
        </div>

        {/* Sub-toolbar: Split Curtain Switch + Save Recipe + 1x/4x Zoom Readout */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1.5">
          <label
            htmlFor={splitSwitchId}
            className={`flex h-8 items-center gap-2 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-2.5 text-[11.5px] ${
              rawUrl
                ? "cursor-pointer text-[var(--ink-primary)]"
                : "cursor-not-allowed text-[var(--ink-muted)] opacity-55"
            }`}
          >
            <SplitCurtainIcon size={14} className="text-[var(--accent-amber)]" />
            <span>拉帘对比模式</span>
            <input
              id={splitSwitchId}
              type="checkbox"
              {...({ switch: "" } as Record<string, string>)}
              disabled={!rawUrl}
              checked={isSplitMode}
              onChange={(e) =>
                handleToggleSplitMode(e.currentTarget.checked, e.currentTarget)
              }
              aria-label="拉帘对比模式"
            />
          </label>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => toggleQuickZoom()}
              aria-label={scale > 1.05 ? "恢复 1× 全图视图" : "快速放大至 4×"}
              className={`font-optic flex h-8 cursor-pointer items-center rounded-[2px] border px-2 text-[11px] tracking-[0.04em] transition-colors ${
                scale > 1.05
                  ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                  : "border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
            >
              {scale > 1.05 ? `${scale.toFixed(1)}× / 1×` : "1× / 4×"}
            </button>

            {proposal ? (
              <button
                type="button"
                onClick={handleOpenRecipeForm}
                aria-expanded={recipeFormOpen}
                className={`flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border px-2.5 text-[11.5px] font-medium transition-colors ${
                  recipeFormOpen
                    ? "border-[var(--accent-amber)] bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                    : "border-[var(--accent-amber)]/55 bg-[var(--bg-void)] text-[var(--accent-amber)] hover:border-[var(--accent-amber)]"
                }`}
              >
                <StarIcon size={13} filled />
                <span>存为暗房配方</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Inline Save Recipe Form */}
        {proposal && recipeFormOpen ? (
          <form
            onSubmit={(e) => void handleSaveRecipeSubmit(e)}
            className="flex items-center gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3.5 py-2"
          >
            <input
              type="text"
              value={recipeName}
              onChange={(e) => setRecipeName(e.target.value)}
              disabled={savingRecipe}
              maxLength={60}
              autoFocus
              placeholder="输入配方名称（如 暗金舞台胶片）"
              aria-label="暗房配方名称"
              className="h-8 min-w-0 flex-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-2.5 text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:border-[var(--accent-amber)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingRecipe || !recipeName.trim()}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] bg-[var(--accent-amber)] px-3 text-[12px] font-medium text-[#0B0B0C] transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              <CheckIcon size={13} />
              <span>{savingRecipe ? "保存中…" : "保存"}</span>
            </button>
            <button
              type="button"
              onClick={() => setRecipeFormOpen(false)}
              aria-label="取消保存配方"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={14} />
            </button>
          </form>
        ) : null}

        {/* Recipe Feedback Banner */}
        {recipeNotice ? (
          <div
            role={recipeNotice.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`flex items-center justify-between gap-2 border-t px-3.5 py-1.5 text-[11.5px] ${
              recipeNotice.kind === "error"
                ? "border-[var(--accent-red)]/40 bg-[var(--accent-red)]/10 text-[var(--ink-primary)]"
                : "border-[var(--accent-amber)]/35 bg-[var(--bg-surface)] text-[var(--accent-amber)]"
            }`}
          >
            <span className="truncate">{recipeNotice.text}</span>
            <button
              type="button"
              onClick={() => setRecipeNotice(null)}
              aria-label="关闭配方提示"
              className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}
      </header>

      {/* Master Inspection Stage: touch-action: none, 1x-4x zoom/pan, hold-to-RAW, split curtain */}
      <section
        ref={stageRef}
        aria-label="母版放大细审与原片对照舞台"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onContextMenu={(e) => e.preventDefault()}
        className="relative min-h-0 flex-1 touch-none select-none overflow-hidden bg-[var(--bg-void)]"
      >
        <div className="absolute inset-2.5 flex items-center justify-center overflow-hidden">
          <div
            ref={frameRef}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
              transformOrigin: "center center",
            }}
            className="relative flex max-h-full max-w-full items-center justify-center will-change-transform"
          >
            {/* Master Layer */}
            <img
              src={masterUrl}
              alt={`${proposal?.label ?? "母版"} ${tier} 成片`}
              draggable={false}
              style={{ aspectRatio: aspectCss }}
              className={`block max-h-full max-w-full rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] object-contain [-webkit-touch-callout:none] ${
                !isSplitMode && flashingRaw && rawUrl ? "opacity-0" : "opacity-100"
              }`}
            />

            {/* Pixel-Aligned Image 1 Original Layer (shared pan/zoom & aspectRatio frame) */}
            {rawUrl ? (
              <img
                src={rawUrl}
                alt="Image 1 原始底片"
                draggable={false}
                style={{
                  aspectRatio: aspectCss,
                  clipPath: isSplitMode
                    ? `inset(0 ${((1 - splitRatio) * 100).toFixed(2)}% 0 0)`
                    : undefined,
                }}
                className={`pointer-events-none absolute inset-0 h-full w-full rounded-[2px] border bg-[var(--bg-surface)] object-contain [-webkit-touch-callout:none] ${
                  isSplitMode
                    ? "border-[var(--border-hairline)] opacity-100"
                    : flashingRaw
                      ? "border-[var(--accent-amber)]/70 opacity-100"
                      : "border-transparent opacity-0"
                }`}
              />
            ) : null}

            {/* Split-Curtain Vertical Hairline Divider */}
            {isSplitMode && rawUrl ? (
              <div
                aria-hidden="true"
                style={{ left: splitPercent }}
                className="pointer-events-none absolute inset-y-0 z-10 -translate-x-1/2"
              >
                <div
                  style={{ transform: `scaleX(${1 / scale})` }}
                  className="h-full w-px bg-[var(--accent-amber)] shadow-[0_0_8px_rgba(0,0,0,0.85)]"
                />
                <div
                  style={{ transform: `translate(-50%, -50%) scale(${1 / scale})` }}
                  className="font-optic absolute left-1/2 top-1/2 flex h-7 w-7 items-center justify-center rounded-full border border-[var(--accent-amber)] bg-[#0B0B0C]/90 text-[11px] text-[var(--accent-amber)] shadow-md"
                >
                  ⇄
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* Stage Overlay Badges (unscaled HUD) */}
        {isSplitMode && rawUrl ? (
          <>
            <span className="font-optic pointer-events-none absolute left-4 top-4 rounded-[2px] border border-[var(--border-hairline)] bg-[#0B0B0C]/82 px-2 py-0.5 text-[10.5px] tracking-[0.08em] text-[var(--ink-primary)] backdrop-blur-xs">
              原图
            </span>
            <span className="font-optic pointer-events-none absolute right-4 top-4 rounded-[2px] border border-[var(--accent-amber)]/55 bg-[#0B0B0C]/82 px-2 py-0.5 text-[10.5px] tracking-[0.08em] text-[var(--accent-amber)] backdrop-blur-xs">
              成片
            </span>
            <span className="font-optic pointer-events-none absolute bottom-3.5 left-1/2 -translate-x-1/2 rounded-[2px] bg-[#0B0B0C]/75 px-2 py-0.5 text-[10px] tracking-[0.06em] text-[var(--ink-muted)] backdrop-blur-xs">
              左右拖动拉帘对比
            </span>
          </>
        ) : (
          <>
            <span
              className={`font-optic pointer-events-none absolute left-4 top-4 rounded-[2px] px-2 py-0.5 text-[10.5px] tracking-[0.1em] backdrop-blur-xs ${
                flashingRaw
                  ? "border border-[var(--accent-amber)] bg-[#0B0B0C]/90 text-[var(--accent-amber)]"
                  : "bg-[#0B0B0C]/75 text-[var(--ink-primary)]"
              }`}
            >
              {flashingRaw ? "00 RAW · 原图" : `${tier} · 成片`}
            </span>
            <span className="font-optic pointer-events-none absolute right-4 top-4 rounded-[2px] bg-[#0B0B0C]/75 px-2 py-0.5 text-[10.5px] tracking-[0.08em] text-[var(--accent-amber)] backdrop-blur-xs">
              {scale.toFixed(1)}×
            </span>
            <span className="font-optic pointer-events-none absolute bottom-3.5 right-4 rounded-[2px] bg-[#0B0B0C]/72 px-2 py-0.5 text-[10px] tracking-[0.05em] text-[var(--ink-muted)] backdrop-blur-xs">
              双指/滚轮缩放 · 双击 {scale > 1.05 ? "1×" : "4×"}
              {rawUrl ? " · 按住看原图" : ""}
            </span>
          </>
        )}
      </section>

      {/* Bottom Export & Flow Bar */}
      <footer className="shrink-0 space-y-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 pb-3.5 pt-2.5">
        {exportStatus ? (
          <div
            role={exportStatus.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`flex items-center justify-between gap-2 rounded-[2px] border px-2.5 py-1.5 text-[12px] ${
              exportStatus.kind === "error"
                ? "border-[var(--accent-red)]/50 bg-[var(--accent-red)]/10 text-[var(--ink-primary)]"
                : exportStatus.kind === "success"
                  ? "border-[var(--accent-amber)]/45 bg-[var(--bg-void)] text-[var(--accent-amber)]"
                  : "border-[var(--border-hairline)] bg-[var(--bg-void)] text-[var(--ink-muted)]"
            }`}
          >
            <span className="truncate">{exportStatus.text}</span>
            <button
              type="button"
              onClick={() => setExportStatus(null)}
              aria-label="关闭导出状态"
              className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        <button
          type="button"
          disabled={exporting}
          onClick={() => void handleExportMaster()}
          className="flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-[2px] bg-[var(--accent-red)] px-4 text-[14px] font-medium tracking-[0.05em] text-[var(--ink-primary)] shadow-[0_8px_24px_rgba(226,35,26,0.28)] transition-opacity hover:opacity-92 active:opacity-85 disabled:cursor-wait disabled:opacity-65"
        >
          <span>{exporting ? "正在写入 EXIF 并导出…" : "存入系统相册"}</span>
        </button>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={!canContinueRefine}
            onClick={() => {
              if (!canContinueRefine) return;
              triggerTactileTick();
              onContinueRefine();
            }}
            title={
              canContinueRefine
                ? "返回 V3 细审台继续基于 00 RAW 微调"
                : "该历史记录缺少原始底片，无法继续微调"
            }
            className="h-10 cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 text-[12.5px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--accent-amber)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            继续微调
          </button>

          <button
            type="button"
            onClick={() => {
              triggerTactileTick();
              onNextPhoto();
            }}
            className="h-10 cursor-pointer rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-3 text-[12.5px] text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-muted)]"
          >
            修下一张
          </button>
        </div>
      </footer>
    </main>
  );
}
