export interface TelemetryStageData {
  uploadLoadedBytes: number;
  uploadTotalBytes: number;
  uploadDone: boolean;
  directorPhase: "idle" | "active" | "done" | "skipped";
  directorElapsedMs: number;
  directorDoneCount?: number;
  directorTotalCount?: number;
  renderPhase: "idle" | "active" | "streaming" | "done" | "error" | "aborted";
  renderElapsedMs: number;
  renderBytesReceived: number;
  renderReferenceHint?: string;
  renderModelLabel?: string;
  fallbackNotice?: string;
}

function formatKb(bytes: number): string {
  if (bytes <= 0) return "0KB";
  const kb = bytes / 1024;
  if (kb >= 1024) {
    return `${(kb / 1024).toFixed(1)}MB`;
  }
  return `${Math.round(kb)}KB`;
}

function formatSec(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return `${sec < 10 ? "0" : ""}${sec.toFixed(1)}s`;
}

export function computeRealTelemetryProgress(data: TelemetryStageData): number {
  let pct = 0;

  if (data.uploadDone) {
    pct += 15;
  } else if (data.uploadTotalBytes > 0) {
    pct += Math.min(14, (data.uploadLoadedBytes / data.uploadTotalBytes) * 14);
  }

  if (data.directorPhase === "done" || data.directorPhase === "skipped") {
    pct += 25;
  } else if (data.directorPhase === "active") {
    if (
      data.directorTotalCount &&
      data.directorTotalCount > 0 &&
      data.directorDoneCount !== undefined
    ) {
      pct += 4 + (data.directorDoneCount / data.directorTotalCount) * 18;
    } else {
      pct += 6;
    }
  }

  if (data.renderPhase === "done") {
    pct += 60;
  } else if (data.renderPhase === "streaming") {
    const streamBoost = Math.min(26, (data.renderBytesReceived / (250 * 1024)) * 5);
    pct += 28 + streamBoost;
  } else if (data.renderPhase === "active") {
    pct += 12;
  }

  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function TelemetryBar({
  data,
  active,
  onAbort,
  overrideProgressPct,
}: {
  data: TelemetryStageData;
  active: boolean;
  onAbort?: () => void;
  overrideProgressPct?: number;
}) {
  const totalSegments = 30;
  const pct =
    overrideProgressPct !== undefined
      ? Math.max(0, Math.min(100, Math.round(overrideProgressPct)))
      : computeRealTelemetryProgress(data);
  const litSegments = Math.round((pct / 100) * totalSegments);

  const stage1Text = data.uploadDone
    ? `${formatKb(data.uploadTotalBytes || data.uploadLoadedBytes)} ✓`
    : data.uploadTotalBytes > 0
      ? `${formatKb(data.uploadLoadedBytes)}/${formatKb(data.uploadTotalBytes)}`
      : "准备中";

  const stage2Text =
    data.directorPhase === "skipped"
      ? "直通 ✓"
      : data.directorPhase === "done"
        ? `${(data.directorElapsedMs / 1000).toFixed(1)}s ✓`
        : data.directorPhase === "active"
          ? data.directorTotalCount && data.directorDoneCount !== undefined
            ? `${(data.directorElapsedMs / 1000).toFixed(1)}s (${data.directorDoneCount}/${data.directorTotalCount})`
            : `${(data.directorElapsedMs / 1000).toFixed(1)}s`
          : "待命";

  const modelPrefix = data.fallbackNotice
    ? data.fallbackNotice
    : data.renderModelLabel || "NB3 显影";

  const stage3Text =
    data.renderPhase === "done"
      ? `${pct}% (${formatSec(data.renderElapsedMs)})`
      : data.renderPhase === "aborted"
        ? "已中止"
        : data.renderPhase === "error"
          ? "异常"
          : data.renderPhase === "streaming" && data.renderBytesReceived > 0
            ? `${formatSec(data.renderElapsedMs)} · ${formatKb(data.renderBytesReceived)}`
            : data.renderPhase === "active" || data.renderPhase === "streaming"
              ? formatSec(data.renderElapsedMs)
              : "待命";

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="暗房实时显影进度"
      className="lt-oled rounded-[12px] px-3 py-2"
    >
      <div className="font-optic flex items-center justify-between gap-2 text-[10.5px] leading-tight">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span
            className={
              data.uploadDone
                ? "text-[var(--accent-amber)]"
                : "text-[var(--ink-primary)]"
            }
          >
            传片 {stage1Text}
          </span>
          <span aria-hidden="true" className="text-[var(--ink-muted)]/50">
            ·
          </span>
          <span
            className={
              data.directorPhase === "done" || data.directorPhase === "skipped"
                ? "text-[var(--accent-amber)]"
                : data.directorPhase === "active"
                  ? "text-[var(--ink-primary)]"
                  : "text-[var(--ink-muted)]"
            }
          >
            导演 {stage2Text}
          </span>
          <span aria-hidden="true" className="text-[var(--ink-muted)]/50">
            ·
          </span>
          <span
            className={
              data.renderPhase === "done"
                ? "text-[var(--accent-amber)]"
                : data.renderPhase === "error" || data.renderPhase === "aborted"
                  ? "text-[var(--accent-red)]"
                  : data.renderPhase === "active" || data.renderPhase === "streaming"
                    ? "text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
            }
          >
            {modelPrefix} {stage3Text}
          </span>
        </div>

        {active && onAbort ? (
          <button
            type="button"
            onClick={onAbort}
            className="lt-pill h-5.5 shrink-0 cursor-pointer rounded-full px-2.5 text-[10px] text-[var(--ink-primary)] hover:border-[var(--accent-red)] hover:text-[var(--accent-red)]"
          >
            中止
          </button>
        ) : (
          <span className="font-optic shrink-0 text-[10px] font-semibold text-[var(--accent-amber)]">
            {pct}%
          </span>
        )}
      </div>

      {/* Hairline Warm-Amber Segmented Lightbox Tick Track */}
      <div
        aria-hidden="true"
        className="mt-1.5 flex h-1.5 w-full items-center gap-[2px] rounded-full bg-[#18181D] px-1"
      >
        {Array.from({ length: totalSegments }, (_, idx) => {
          const lit = idx < litSegments;
          return (
            <span
              key={idx}
              className={`h-[3px] flex-1 rounded-full transition-colors duration-150 ${
                lit
                  ? "bg-[var(--accent-amber)] shadow-[0_0_6px_rgba(228,168,75,0.65)]"
                  : "bg-white/[0.07]"
              }`}
            />
          );
        })}
      </div>
    </div>
  );
}
