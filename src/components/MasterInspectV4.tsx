import {
  useEffect,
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
import {
  exportMasterWithExif,
  formatExifBarLines,
  type ExifMetadata,
} from "../lib/exif";
import { shareOrDownloadMaster } from "../lib/share";
import { triggerTactileTick } from "../lib/tactile";
import {
  ArrowLeftIcon,
  CheckIcon,
  CloseIcon,
  DownloadTrayIcon,
  SplitCurtainIcon,
  StarIcon,
  TuneSlidersIcon,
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
  onBack: () => void;
  onContinueRefine: () => void;
  onNextPhoto: () => void;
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

function extractShortExifDate(exif?: ExifMetadata): string | null {
  if (!exif?.dateTimeOriginal) return null;
  const match = exif.dateTimeOriginal.match(/^(\d{4})[:-](\d{2})[:-](\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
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
  onBack,
  onContinueRefine,
  onNextPhoto,
}: MasterInspectV4Props) {
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [flashingRaw, setFlashingRaw] = useState(false);
  const [isSplitMode, setIsSplitMode] = useState(false);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [masterDims, setMasterDims] = useState<{ w: number; h: number } | null>(
    null
  );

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
    setMasterDims(null);
    setRecipeFormOpen(false);
    setRecipeName("");
    setRecipeNotice(null);
    setExportStatus(null);
  }, [masterUrl]);

  useEffect(() => {
    return () => {
      clearHoldTimer();
    };
  }, []);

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
      // Ignore synthetic events
    }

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

  function handleToggleSplitMode() {
    if (!rawUrl) return;
    triggerTactileTick();
    clearHoldTimer();
    setFlashingRaw(false);
    setIsSplitMode((prev) => !prev);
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
  const exifLines = exif ? formatExifBarLines(exif, aspectRatio) : null;
  const shortDate = extractShortExifDate(exif);
  const compactExif =
    exif && exif.hasExif && exifLines
      ? `${exifLines.primary} · ${exifLines.secondary
          .split(" · ")
          .filter((p) => p && p !== aspectRatio)
          .slice(0, 3)
          .join(" · ")}`
      : masterDims
        ? `${masterDims.w}×${masterDims.h} · ${tier}`
        : `${tier} · ${aspectRatio}`;

  return (
    <main className="darkroom-shell h-[100dvh] w-full overflow-hidden">
      {/* Single-Row Native Navigation Header */}
      <header className="lt-header shrink-0">
        <div className="grid h-12 grid-cols-[auto_1fr_auto] items-center gap-2 px-3">
          <button
            type="button"
            onClick={() => {
              triggerTactileTick();
              onBack();
            }}
            aria-label="返回上一页"
            className="lt-nav-pill flex h-8 cursor-pointer items-center gap-1 px-3 text-[12.5px] font-medium"
          >
            <ArrowLeftIcon size={14} />
            <span>返回</span>
          </button>

          <h1 className="truncate text-center text-[13.5px] font-semibold text-[var(--ink-primary)]">
            {proposal ? `${proposal.label} · ${tier}` : `成片验收 · ${tier}`}
          </h1>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={!rawUrl}
              aria-pressed={isSplitMode}
              onClick={handleToggleSplitMode}
              aria-label="拉帘对比原片"
              title="拉帘对比原片"
              className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                isSplitMode ? "lt-pill-amber" : "lt-pill text-[var(--ink-primary)]"
              }`}
            >
              <SplitCurtainIcon size={14} />
            </button>

            {proposal ? (
              <button
                type="button"
                onClick={handleOpenRecipeForm}
                aria-expanded={recipeFormOpen}
                className="lt-pill-amber flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium"
              >
                <StarIcon size={12} filled />
                <span>存配方</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Inline Save Recipe Form (Collapsible) */}
        {proposal && recipeFormOpen ? (
          <form
            onSubmit={(e) => void handleSaveRecipeSubmit(e)}
            className="flex items-center gap-2 border-t border-white/[0.06] bg-[#131316] px-3 py-2"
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
              className="lt-oled h-8 min-w-0 flex-1 rounded-full px-3 text-[12px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/75 focus:border-[var(--accent-amber)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={savingRecipe || !recipeName.trim()}
              className="lt-amber-cta flex h-8 shrink-0 cursor-pointer items-center gap-1 px-3 text-[12px] font-semibold disabled:opacity-45"
            >
              <CheckIcon size={13} />
              <span>{savingRecipe ? "保存中…" : "保存"}</span>
            </button>
            <button
              type="button"
              onClick={() => setRecipeFormOpen(false)}
              aria-label="取消保存配方"
              className="lt-pill flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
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
            className={`flex items-center justify-between gap-2 border-t px-4 py-1.5 text-[11.5px] ${
              recipeNotice.kind === "error"
                ? "border-[var(--accent-red)]/45 bg-[var(--accent-red)]/12 text-[var(--ink-primary)]"
                : "border-[var(--accent-amber)]/35 bg-[#19150E] text-[var(--accent-amber)]"
            }`}
          >
            <span className="truncate">{recipeNotice.text}</span>
            <button
              type="button"
              onClick={() => setRecipeNotice(null)}
              aria-label="关闭配方提示"
              className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}
      </header>

      {/* Full-Bleed Master Inspection Stage */}
      <section
        ref={stageRef}
        aria-label="母版放大细审与原片对照舞台"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onContextMenu={(e) => e.preventDefault()}
        className="relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden bg-[#070709] px-2.5 py-2.5"
      >
        <div className="flex h-full w-full items-center justify-center overflow-hidden">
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
              alt={`${proposal?.label ?? "成片"} ${tier} 成片`}
              draggable={false}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setMasterDims({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              style={{ aspectRatio: aspectCss }}
              className={`block max-h-full max-w-full rounded-[12px] object-contain shadow-[0_18px_46px_rgba(0,0,0,0.85)] [-webkit-touch-callout:none] ${
                !isSplitMode && flashingRaw && rawUrl ? "opacity-0" : "opacity-100"
              }`}
            />

            {/* Pixel-Aligned Original Layer */}
            {rawUrl ? (
              <img
                src={rawUrl}
                alt="原始底片对照"
                draggable={false}
                style={{
                  aspectRatio: aspectCss,
                  clipPath: isSplitMode
                    ? `inset(0 ${((1 - splitRatio) * 100).toFixed(2)}% 0 0)`
                    : undefined,
                }}
                className={`pointer-events-none absolute inset-0 h-full w-full rounded-[12px] object-contain [-webkit-touch-callout:none] ${
                  isSplitMode
                    ? "opacity-100"
                    : flashingRaw
                      ? "opacity-100 ring-1 ring-[var(--accent-amber)]/75"
                      : "opacity-0"
                }`}
              />
            ) : null}

            {/* Warm Brass Split-Curtain Vertical Line & Handle */}
            {isSplitMode && rawUrl ? (
              <div
                aria-hidden="true"
                style={{ left: splitPercent }}
                className="pointer-events-none absolute inset-y-0 z-10 -translate-x-1/2"
              >
                <div
                  style={{ transform: `scaleX(${1 / scale})` }}
                  className="h-full w-[1.5px] bg-[var(--accent-amber)] shadow-[0_0_8px_rgba(0,0,0,0.9)]"
                />
                <div
                  style={{ transform: `translate(-50%, -50%) scale(${1 / scale})` }}
                  className="lt-amber-cta font-optic absolute left-1/2 top-1/2 flex h-8 w-8 items-center justify-center rounded-full text-[11px] font-bold shadow-lg"
                >
                  ‹›
                </div>
              </div>
            ) : null}
          </div>
        </div>

        {/* Clean Floating HUD Chips (Minimal Overlays) */}
        {isSplitMode && rawUrl ? (
          <>
            <span className="lt-glass-chip pointer-events-none absolute left-4 top-4 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--ink-primary)]">
              原片
            </span>
            <span className="lt-glass-chip pointer-events-none absolute right-4 top-4 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-amber)]">
              成片
            </span>
          </>
        ) : flashingRaw ? (
          <span className="pointer-events-none absolute left-4 top-4 rounded-full border border-[var(--accent-amber)] bg-[#0B0B0D]/85 px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-amber)] backdrop-blur-md">
            原片对照
          </span>
        ) : null}

        {scale > 1.05 ? (
          <button
            type="button"
            onClick={() => toggleQuickZoom()}
            aria-label="双击或点按恢复 1× 全图视图"
            className="lt-glass-chip font-optic absolute right-4 top-4 cursor-pointer rounded-full px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-amber)]"
          >
            {scale.toFixed(1)}× · 还原
          </button>
        ) : null}

        <span className="lt-glass-chip font-optic pointer-events-none absolute bottom-3.5 left-1/2 max-w-[90%] -translate-x-1/2 truncate rounded-full px-3 py-1 text-[10.5px] text-[var(--ink-primary)]/90">
          {compactExif}
        </span>
      </section>

      {/* Bottom Export & Flow Deck */}
      <footer className="lt-deck shrink-0 space-y-2.5 px-3 pb-3 pt-2.5">
        {exportStatus ? (
          <div
            role={exportStatus.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`flex items-center justify-between gap-2 rounded-[10px] border px-3 py-1.5 text-[11.5px] ${
              exportStatus.kind === "error"
                ? "border-[var(--accent-red)]/55 bg-[var(--accent-red)]/12 text-[var(--ink-primary)]"
                : exportStatus.kind === "success"
                  ? "border-[var(--accent-amber)]/50 bg-[#19150E] text-[var(--accent-amber)]"
                  : "border-white/10 bg-[#121216] text-[var(--ink-muted)]"
            }`}
          >
            <span className="truncate">{exportStatus.text}</span>
            <button
              type="button"
              onClick={() => setExportStatus(null)}
              aria-label="关闭导出状态"
              className="shrink-0 cursor-pointer text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
            >
              <CloseIcon size={13} />
            </button>
          </div>
        ) : null}

        <button
          type="button"
          disabled={exporting}
          onClick={() => void handleExportMaster()}
          className="lt-crimson-cta flex h-[50px] w-full cursor-pointer flex-col items-center justify-center px-4 text-white disabled:cursor-wait disabled:opacity-65"
        >
          <span className="flex items-center gap-1.5 text-[14.5px] font-semibold tracking-[0.02em]">
            <DownloadTrayIcon size={15} />
            <span>{exporting ? "正在写入 EXIF 并导出…" : "存入系统相册"}</span>
          </span>
          <span className="text-[10.5px] text-white/80">
            保留原片 EXIF 与时间{shortDate ? ` · ${shortDate}` : ""}
          </span>
        </button>

        <div className="grid grid-cols-2 gap-2.5">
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
                ? "基于当前原片继续微调"
                : "该历史记录缺少原始底片，无法继续微调"
            }
            className="lt-pill flex h-10 cursor-pointer items-center justify-center gap-1.5 rounded-[12px] px-3 text-[13px] font-medium hover:text-[var(--accent-amber)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <TuneSlidersIcon size={14} />
            <span>继续微调</span>
          </button>

          <button
            type="button"
            onClick={() => {
              triggerTactileTick();
              onNextPhoto();
            }}
            className="lt-pill flex h-10 cursor-pointer items-center justify-center rounded-[12px] px-3 text-[13px] font-medium hover:text-[var(--ink-primary)]"
          >
            修下一张
          </button>
        </div>
      </footer>
    </main>
  );
}
