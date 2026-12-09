import { useEffect, useId, useRef, useState } from "react";
import type { DirectorProposal, ReferenceRole } from "../../shared/contracts";
import {
  isAbortError,
  isUnauthorizedError,
  planDirector,
  renderDirector,
} from "../api/client";
import { aspectRatioToCss } from "../lib/aspect";
import {
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { triggerTactileTick } from "../lib/tactile";
import { ApertureIcon, ArrowLeftIcon, DiceIcon, RerollIcon } from "./Icons";

export interface ProofTileState {
  slot: 1 | 2 | 3;
  status: "loading" | "success" | "error";
  objectUrl?: string;
  blob?: Blob;
  errorMessage?: string;
}

export type ProofTilesMap = Record<1 | 2 | 3, ProofTileState>;

interface BatchTrigger {
  seq: number;
  mode: "balanced" | "wild";
  scope?: string;
}

function createInitialTiles(): ProofTilesMap {
  return {
    1: { slot: 1, status: "loading" },
    2: { slot: 2, status: "loading" },
    3: { slot: 3, status: "loading" },
  };
}

function formatSlotIndex(slot: 1 | 2 | 3): string {
  return `0${slot}`;
}

export interface ContactSheetV2Props {
  master: PreparedMasterImage;
  referenceImage?: PreparedReferenceImage | null;
  referenceRole?: ReferenceRole;
  initialScope?: string;
  hidden?: boolean;
  onResetToV1: () => void;
  onSelectProof: (
    slot: 1 | 2 | 3,
    proposals: DirectorProposal[],
    tiles: ProofTilesMap
  ) => void;
  onTilesUpdated?: (proposals: DirectorProposal[], tiles: ProofTilesMap) => void;
}

export function ContactSheetV2({
  master,
  referenceImage = null,
  referenceRole = "tone_color",
  initialScope,
  hidden = false,
  onResetToV1,
  onSelectProof,
  onTilesUpdated,
}: ContactSheetV2Props) {
  const wildSwitchId = useId();
  const [batch, setBatch] = useState<BatchTrigger>({
    seq: 1,
    mode: "balanced",
    scope: initialScope,
  });
  const [planPhase, setPlanPhase] = useState<"loading" | "ready" | "error">("loading");
  const [planError, setPlanError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<DirectorProposal[]>([]);
  const [tiles, setTiles] = useState<ProofTilesMap>(createInitialTiles);

  const batchAbortRef = useRef<AbortController | null>(null);
  const excludedGeneIdsRef = useRef<Set<string>>(new Set());
  const proposalsRef = useRef<DirectorProposal[]>([]);
  const tilesRef = useRef<ProofTilesMap>(tiles);
  const tileUrlsRef = useRef<Record<1 | 2 | 3, string | undefined>>({
    1: undefined,
    2: undefined,
    3: undefined,
  });

  const onTilesUpdatedRef = useRef(onTilesUpdated);
  onTilesUpdatedRef.current = onTilesUpdated;

  function revokeAllTileUrls() {
    for (const slot of [1, 2, 3] as const) {
      const existing = tileUrlsRef.current[slot];
      if (existing) {
        revokeObjectUrlSafe(existing);
        tileUrlsRef.current[slot] = undefined;
      }
    }
  }

  function commitTile(slot: 1 | 2 | 3, nextTile: ProofTileState) {
    setTiles((prev) => {
      const next: ProofTilesMap = {
        ...prev,
        [slot]: nextTile,
      };
      tilesRef.current = next;
      onTilesUpdatedRef.current?.(proposalsRef.current, next);
      return next;
    });
  }

  async function renderCellWithAutoRetry(
    proposal: DirectorProposal,
    signal: AbortSignal
  ) {
    const slot = proposal.slot;
    const renderPayload = {
      compiledPrompt: proposal.compiledPrompt,
      aspectRatio: master.aspectRatio,
      tier: "1K" as const,
      image1Base64: master.workingBase64,
      image1MimeType: master.mimeType,
      ...(referenceImage
        ? {
            image2Base64: referenceImage.workingBase64,
            image2MimeType: referenceImage.mimeType,
          }
        : {}),
    };

    const runAttempt = () => renderDirector(renderPayload, signal);

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) return;
      try {
        const result = await runAttempt();
        if (signal.aborted) {
          revokeObjectUrlSafe(result.objectUrl);
          return;
        }
        const prevUrl = tileUrlsRef.current[slot];
        if (prevUrl && prevUrl !== result.objectUrl) {
          revokeObjectUrlSafe(prevUrl);
        }
        tileUrlsRef.current[slot] = result.objectUrl;
        commitTile(slot, {
          slot,
          status: "success",
          objectUrl: result.objectUrl,
          blob: result.blob,
        });
        return;
      } catch (err) {
        if (signal.aborted || isAbortError(err) || isUnauthorizedError(err)) {
          return;
        }
        lastErr = err;
        // Silent 1x auto-retry on first failure; if second attempt fails, fall through to ERROR
      }
    }

    if (signal.aborted) return;
    commitTile(slot, {
      slot,
      status: "error",
      errorMessage:
        lastErr instanceof Error && lastErr.message
          ? lastErr.message
          : "显影失败",
    });
  }

  useEffect(() => {
    batchAbortRef.current?.abort();
    const controller = new AbortController();
    batchAbortRef.current = controller;

    revokeAllTileUrls();
    const freshTiles = createInitialTiles();
    tilesRef.current = freshTiles;
    proposalsRef.current = [];
    setProposals([]);
    setTiles(freshTiles);
    setPlanPhase("loading");
    setPlanError(null);

    const excluded = Array.from(excludedGeneIdsRef.current);

    void (async () => {
      try {
        const planRes = await planDirector(
          {
            mode: batch.mode,
            scope: batch.scope,
            aspectRatio: master.aspectRatio,
            image1PreviewBase64: master.previewBase64,
            image1MimeType: master.mimeType,
            excludedGeneIds: excluded.length > 0 ? excluded : undefined,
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

        const nextProposals = planRes.proposals.slice(0, 3);
        proposalsRef.current = nextProposals;
        setProposals(nextProposals);
        setPlanPhase("ready");

        await Promise.allSettled(
          nextProposals.map((proposal) =>
            renderCellWithAutoRetry(proposal, controller.signal)
          )
        );
      } catch (err) {
        if (
          controller.signal.aborted ||
          isAbortError(err) ||
          isUnauthorizedError(err)
        ) {
          return;
        }
        setPlanPhase("error");
        setPlanError(
          err instanceof Error && err.message
            ? err.message
            : "暗房导演构思失败，请重试"
        );
      }
    })();

    return () => {
      controller.abort();
    };
    // Intentionally keyed by batch trigger & current master/reference identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch.seq, batch.mode, batch.scope, master, referenceImage, referenceRole]);

  // Final cleanup on unmount
  useEffect(() => {
    return () => {
      batchAbortRef.current?.abort();
      revokeAllTileUrls();
    };
  }, []);

  function accumulateCurrentGenes() {
    for (const proposal of proposalsRef.current) {
      for (const geneId of proposal.rawGeneIds) {
        excludedGeneIdsRef.current.add(geneId);
      }
    }
  }

  function handleShuffleBatch() {
    triggerTactileTick();
    accumulateCurrentGenes();
    setBatch((prev) => ({
      ...prev,
      seq: prev.seq + 1,
    }));
  }

  function handleToggleWild(checked: boolean, switchEl: HTMLInputElement) {
    triggerTactileTick(switchEl);
    accumulateCurrentGenes();
    setBatch((prev) => ({
      ...prev,
      seq: prev.seq + 1,
      mode: checked ? "wild" : "balanced",
    }));
  }

  function handleRerollSingleCell(slot: 1 | 2 | 3) {
    const proposal = proposalsRef.current.find((p) => p.slot === slot);
    if (!proposal) return;
    const signal = batchAbortRef.current?.signal;
    if (!signal || signal.aborted) return;

    triggerTactileTick();
    const prevUrl = tileUrlsRef.current[slot];
    if (prevUrl) {
      revokeObjectUrlSafe(prevUrl);
      tileUrlsRef.current[slot] = undefined;
    }

    commitTile(slot, { slot, status: "loading" });
    void renderCellWithAutoRetry(proposal, signal);
  }

  function handleResetPhoto() {
    batchAbortRef.current?.abort();
    revokeAllTileUrls();
    onResetToV1();
  }

  const aspectCss = aspectRatioToCss(master.aspectRatio);

  return (
    <main
      aria-hidden={hidden || undefined}
      className={`darkroom-shell h-[100dvh] w-full overflow-hidden ${
        hidden ? "hidden" : ""
      }`}
    >
      {/* Top Bar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-void)] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent-red)]"
          />
          <span className="font-optic shrink-0 text-[11px] font-medium tracking-[0.14em] text-[var(--ink-primary)] uppercase">
            V2 · CONTACT SHEET
          </span>
          <span className="truncate rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-primary)]">
            {batch.scope ?? "自由盲盒"}
          </span>
          <span
            className={`font-optic shrink-0 rounded-[2px] border px-1.5 py-0.5 text-[10px] tracking-[0.06em] ${
              batch.mode === "wild"
                ? "border-[var(--accent-amber)]/65 bg-[var(--accent-amber)]/14 text-[var(--accent-amber)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--ink-muted)]"
            }`}
          >
            {batch.mode === "wild" ? "野路子" : "均衡"}
          </span>
        </div>

        <button
          type="button"
          onClick={handleResetPhoto}
          className="flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11.5px] text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-muted)]"
        >
          <ArrowLeftIcon size={13} />
          <span>重选照片</span>
        </button>
      </header>

      {/* Center 2x2 Aspect-Locked Grid */}
      <section
        aria-label="四宫格暗房印样灯箱"
        className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-3 py-3"
      >
        {planPhase === "error" ? (
          <div
            role="alert"
            className="flex w-full max-w-[380px] flex-col items-center gap-3 rounded-[2px] border border-[var(--accent-red)]/45 bg-[var(--bg-surface)] p-5 text-center"
          >
            <p className="text-[13px] text-[var(--ink-primary)]">
              {planError ?? "小样规划失败"}
            </p>
            <button
              type="button"
              onClick={handleShuffleBatch}
              className="flex h-9 cursor-pointer items-center gap-1.5 rounded-[2px] bg-[var(--accent-red)] px-4 text-[12.5px] font-medium text-[var(--ink-primary)] hover:opacity-92"
            >
              <RerollIcon size={14} />
              <span>重新摇片</span>
            </button>
          </div>
        ) : (
          <div className="grid w-full max-w-[460px] grid-cols-2 gap-2.5">
            {/* Cell 00 RAW */}
            <div
              style={{ aspectRatio: aspectCss }}
              className="relative overflow-hidden rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)]"
            >
              <img
                src={master.workingObjectUrl}
                alt="00 RAW 原片基准"
                className="h-full w-full object-cover"
              />
              <span className="font-optic pointer-events-none absolute left-1.5 top-1.5 rounded-[2px] bg-[#0B0B0C]/80 px-1.5 py-0.5 text-[10px] tracking-[0.1em] text-[var(--ink-primary)] backdrop-blur-xs">
                00 RAW
              </span>
              <span className="font-optic pointer-events-none absolute bottom-1.5 right-1.5 rounded-[2px] bg-[#0B0B0C]/75 px-1.5 py-0.5 text-[10px] tracking-[0.06em] text-[var(--ink-muted)] backdrop-blur-xs">
                {master.aspectRatio}
              </span>
            </div>

            {/* Cells 01, 02, 03 */}
            {([1, 2, 3] as const).map((slot) => {
              const tile = tiles[slot];
              const proposal = proposals.find((p) => p.slot === slot);
              const slotIndex = formatSlotIndex(slot);

              if (tile.status === "success" && tile.objectUrl && proposal) {
                return (
                  <button
                    key={slot}
                    type="button"
                    onClick={() => {
                      triggerTactileTick();
                      onSelectProof(slot, proposalsRef.current, tilesRef.current);
                    }}
                    style={{ aspectRatio: aspectCss }}
                    aria-label={`${slotIndex} ${proposal.label}，点击放大细审`}
                    className="group relative cursor-pointer overflow-hidden rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-left transition-colors hover:border-[var(--accent-amber)]"
                  >
                    <img
                      src={tile.objectUrl}
                      alt={`${slotIndex} ${proposal.label}`}
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.015]"
                    />
                    <span className="font-optic pointer-events-none absolute left-1.5 top-1.5 rounded-[2px] bg-[#0B0B0C]/80 px-1.5 py-0.5 text-[10px] tracking-[0.1em] text-[var(--accent-amber)] backdrop-blur-xs">
                      {slotIndex}
                    </span>
                    <span className="pointer-events-none absolute bottom-1.5 left-1.5 max-w-[calc(100%-12px)] truncate rounded-[2px] bg-[#0B0B0C]/80 px-2 py-0.5 text-[11px] font-medium tracking-[0.02em] text-[var(--ink-primary)] backdrop-blur-xs">
                      {proposal.label}
                    </span>
                  </button>
                );
              }

              if (tile.status === "error") {
                return (
                  <div
                    key={slot}
                    style={{ aspectRatio: aspectCss }}
                    className="relative flex flex-col items-center justify-center gap-2 overflow-hidden rounded-[2px] border border-[var(--accent-red)]/45 bg-[var(--bg-surface)] p-3 text-center"
                  >
                    <span className="font-optic absolute left-1.5 top-1.5 rounded-[2px] bg-[var(--bg-void)] px-1.5 py-0.5 text-[10px] tracking-[0.1em] text-[var(--ink-muted)]">
                      {slotIndex}
                    </span>
                    <p className="line-clamp-2 text-[11px] leading-snug text-[var(--ink-muted)]">
                      {tile.errorMessage ?? "该格显影异常"}
                    </p>
                    <button
                      type="button"
                      onClick={() => handleRerollSingleCell(slot)}
                      className="flex h-8 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--accent-amber)]/65 bg-[var(--bg-elevated)] px-2.5 text-[11.5px] font-medium text-[var(--accent-amber)] transition-colors hover:bg-[var(--accent-amber)]/12"
                    >
                      <RerollIcon size={13} />
                      <span>单格重洗</span>
                    </button>
                  </div>
                );
              }

              // LOADING state
              return (
                <div
                  key={slot}
                  style={{ aspectRatio: aspectCss }}
                  aria-busy="true"
                  aria-label={`${slotIndex} 正在显影 1K 小样`}
                  className="relative flex flex-col items-center justify-center gap-2 overflow-hidden rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3 text-center"
                >
                  <span className="font-optic absolute left-1.5 top-1.5 rounded-[2px] bg-[var(--bg-void)] px-1.5 py-0.5 text-[10px] tracking-[0.1em] text-[var(--accent-amber)]">
                    {slotIndex}
                  </span>
                  <ApertureIcon
                    size={20}
                    className="animate-spin text-[var(--accent-amber)]/80"
                  />
                  <span className="font-optic text-[10px] tracking-[0.12em] text-[var(--ink-muted)]">
                    {planPhase === "loading" ? "DIRECTOR…" : "1K DEVELOPING…"}
                  </span>
                  {proposal ? (
                    <span className="max-w-full truncate rounded-[2px] bg-[var(--bg-void)] px-2 py-0.5 text-[11px] text-[var(--ink-primary)]">
                      {proposal.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Bottom Bar */}
      <footer className="shrink-0 space-y-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 pb-3.5 pt-2.5">
        <div className="flex items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={handleShuffleBatch}
            className="flex h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3.5 text-[13.5px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--accent-amber)]/75"
          >
            <DiceIcon size={16} />
            <span>换一批</span>
          </button>

          <label
            htmlFor={wildSwitchId}
            className="flex h-11 shrink-0 cursor-pointer items-center gap-2.5 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-void)] px-3"
          >
            <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
              野路子
            </span>
            <input
              id={wildSwitchId}
              type="checkbox"
              {...({ switch: "" } as Record<string, string>)}
              checked={batch.mode === "wild"}
              onChange={(e) => handleToggleWild(e.currentTarget.checked, e.currentTarget)}
              aria-label="野路子模式"
            />
          </label>
        </div>

        <p className="text-center text-[11px] tracking-[0.04em] text-[var(--ink-muted)]">
          点任意小样放大细审
        </p>
      </footer>
    </main>
  );
}
