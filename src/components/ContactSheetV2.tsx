import { useEffect, useId, useRef, useState } from "react";
import type { DirectorProposal, ReferenceRole } from "../../shared/contracts";
import {
  ensureUploadedAsset,
  isAbortError,
  isRenderError,
  isUnauthorizedError,
  planDirectorStream,
  renderDirectorStream,
} from "../api/client";
import { aspectRatioToCss } from "../lib/aspect";
import {
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "../lib/image-pipeline";
import { triggerTactileTick } from "../lib/tactile";
import { ShutterApertureSpinner } from "./HardwareBezel";
import { ArrowLeftIcon, RerollIcon } from "./Icons";
import { TelemetryBar, type TelemetryStageData } from "./TelemetryBar";

export interface ProofTileState {
  slot: 1 | 2 | 3;
  status: "loading" | "success" | "error" | "aborted";
  objectUrl?: string;
  blob?: Blob;
  errorMessage?: string;
  attempt: number;
  phase:
    | "waiting_plan"
    | "uploading"
    | "upstream_waiting"
    | "streaming"
    | "decoding"
    | "done"
    | "error"
    | "aborted";
  startedAtMs: number;
  finishedElapsedMs?: number;
  bytesReceived: number;
}

export type ProofTilesMap = Record<1 | 2 | 3, ProofTileState>;

interface BatchTrigger {
  seq: number;
  mode: "balanced" | "wild";
  scope?: string;
}

function createInitialTiles(nowMs: number): ProofTilesMap {
  return {
    1: {
      slot: 1,
      status: "loading",
      attempt: 1,
      phase: "waiting_plan",
      startedAtMs: nowMs,
      bytesReceived: 0,
    },
    2: {
      slot: 2,
      status: "loading",
      attempt: 1,
      phase: "waiting_plan",
      startedAtMs: nowMs,
      bytesReceived: 0,
    },
    3: {
      slot: 3,
      status: "loading",
      attempt: 1,
      phase: "waiting_plan",
      startedAtMs: nowMs,
      bytesReceived: 0,
    },
  };
}

function formatSlotIndex(slot: 1 | 2 | 3): string {
  return `0${slot}`;
}

function formatStreamBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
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
  const [planPhase, setPlanPhase] = useState<"loading" | "ready" | "error" | "aborted">(
    "loading"
  );
  const [planError, setPlanError] = useState<string | null>(null);
  const [preliminaryLabels, setPreliminaryLabels] = useState<
    Partial<Record<1 | 2 | 3, string>>
  >({});
  const [proposals, setProposals] = useState<DirectorProposal[]>([]);
  const [tiles, setTiles] = useState<ProofTilesMap>(() =>
    createInitialTiles(Date.now())
  );

  // Truthful Telemetry State
  const [batchStartMs, setBatchStartMs] = useState<number>(() => Date.now());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [planUploadStats, setPlanUploadStats] = useState({
    loaded: 0,
    total: 0,
    done: false,
  });
  const [renderUploadStats, setRenderUploadStats] = useState({
    loaded: 0,
    total: 0,
    done: false,
  });
  const [directorStats, setDirectorStats] = useState({
    doneCount: 0,
    elapsedMs: 0,
    done: false,
  });
  const [renderStartMs, setRenderStartMs] = useState<number | null>(null);
  const [renderFinishedMs, setRenderFinishedMs] = useState<number | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | undefined>(undefined);

  const batchAbortRef = useRef<AbortController | null>(null);
  const excludedGeneIdsRef = useRef<Set<string>>(new Set());
  const proposalsRef = useRef<DirectorProposal[]>([]);
  const tilesRef = useRef<ProofTilesMap>(tiles);
  const dispatchedSlotsRef = useRef<Set<number>>(new Set());
  const tileUrlsRef = useRef<Record<1 | 2 | 3, string | undefined>>({
    1: undefined,
    2: undefined,
    3: undefined,
  });

  const onTilesUpdatedRef = useRef(onTilesUpdated);
  onTilesUpdatedRef.current = onTilesUpdated;

  const isBusy =
    planPhase === "loading" ||
    ([1, 2, 3] as const).some((s) => tiles[s].status === "loading");

  useEffect(() => {
    if (!isBusy) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 100);
    return () => {
      window.clearInterval(timer);
    };
  }, [isBusy]);

  function revokeAllTileUrls() {
    for (const slot of [1, 2, 3] as const) {
      const existing = tileUrlsRef.current[slot];
      if (existing) {
        revokeObjectUrlSafe(existing);
        tileUrlsRef.current[slot] = undefined;
      }
    }
  }

  function updateTile(
    slot: 1 | 2 | 3,
    updater: (prev: ProofTileState) => ProofTileState
  ) {
    setTiles((prev) => {
      const nextTile = updater(prev[slot]);
      const next: ProofTilesMap = {
        ...prev,
        [slot]: nextTile,
      };
      tilesRef.current = next;
      onTilesUpdatedRef.current?.(proposalsRef.current, next);
      return next;
    });
  }

  function upsertProposal(proposal: DirectorProposal) {
    const existingIdx = proposalsRef.current.findIndex(
      (p) => p.slot === proposal.slot
    );
    const nextList =
      existingIdx >= 0
        ? proposalsRef.current.map((p, idx) =>
            idx === existingIdx ? proposal : p
          )
        : [...proposalsRef.current, proposal].sort((a, b) => a.slot - b.slot);
    proposalsRef.current = nextList;
    setProposals(nextList);
  }

  async function renderCellWithAutoRetry(
    proposal: DirectorProposal,
    signal: AbortSignal,
    assetIdsPromise?: Promise<{
      image1AssetId?: string;
      image2AssetId?: string;
    }>
  ) {
    const slot = proposal.slot;
    const cellStart = Date.now();
    setRenderStartMs((prev) => prev ?? cellStart);

    const resolvedAssets = assetIdsPromise
      ? await assetIdsPromise.catch(() => ({
          image1AssetId: undefined,
          image2AssetId: undefined,
        }))
      : { image1AssetId: undefined, image2AssetId: undefined };

    if (signal.aborted) return;

    // Lightweight 1K proof payload: prefers cached DO assetId (~1 KB wire request!)
    // while keeping proofBase64 strictly as automatic fallback if DO cache expires.
    const basePayload = {
      compiledPrompt: proposal.compiledPrompt,
      aspectRatio: master.aspectRatio,
      tier: "1K" as const,
      delivery: "binary_result" as const,
      image1AssetId: resolvedAssets.image1AssetId,
      image1Base64: master.proofBase64,
      image1MimeType: master.mimeType,
      ...(referenceImage
        ? {
            image2AssetId: resolvedAssets.image2AssetId,
            image2Base64: referenceImage.proofBase64,
            image2MimeType: referenceImage.mimeType,
          }
        : {}),
    };

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (signal.aborted) return;

      updateTile(slot, (prev) => ({
        ...prev,
        status: "loading",
        attempt,
        phase: "uploading",
        startedAtMs: attempt === 1 ? cellStart : prev.startedAtMs,
        bytesReceived: 0,
        errorMessage: undefined,
      }));

      try {
        const result = await renderDirectorStream(
          { ...basePayload, attempt },
          {
            onUploadProgress: (loaded, total, done) => {
              if (signal.aborted) return;
              setRenderUploadStats((prev) => ({
                loaded: Math.max(prev.loaded, loaded),
                total: Math.max(prev.total, total),
                done: prev.done || done,
              }));
            },
            onProgress: (ev) => {
              if (signal.aborted) return;
              if (ev.fallbackFrom) {
                setFallbackNotice(
                  ev.fallbackReason === "TIMEOUT"
                    ? "NB3超时→自动切备用"
                    : "NB3拥堵→自动切备用"
                );
              }
              updateTile(slot, (prev) => ({
                ...prev,
                attempt: ev.attempt || attempt,
                phase:
                  ev.phase === "uploading"
                    ? "uploading"
                    : ev.phase === "streaming"
                      ? "streaming"
                      : ev.phase === "decoding"
                        ? "decoding"
                        : "upstream_waiting",
                bytesReceived: Math.max(prev.bytesReceived, ev.bytesReceived),
              }));
            },
          },
          signal
        );

        if (signal.aborted) {
          revokeObjectUrlSafe(result.objectUrl);
          return;
        }

        const prevUrl = tileUrlsRef.current[slot];
        if (prevUrl && prevUrl !== result.objectUrl) {
          revokeObjectUrlSafe(prevUrl);
        }
        tileUrlsRef.current[slot] = result.objectUrl;
        const finishedMs = Date.now() - cellStart;

        updateTile(slot, (prev) => ({
          ...prev,
          slot,
          status: "success",
          phase: "done",
          objectUrl: result.objectUrl,
          blob: result.blob,
          finishedElapsedMs: finishedMs,
        }));
        return;
      } catch (err) {
        if (signal.aborted || isAbortError(err) || isUnauthorizedError(err)) {
          return;
        }
        lastErr = err;
        // Silent 1x auto-retry with live #2 notice before giving up
      }
    }

    if (signal.aborted) return;
    const finishedMs = Date.now() - cellStart;
    updateTile(slot, (prev) => ({
      ...prev,
      slot,
      status: "error",
      phase: "error",
      finishedElapsedMs: finishedMs,
      errorMessage:
        lastErr instanceof Error && lastErr.message
          ? lastErr.message
          : "显影失败",
    }));
  }

  useEffect(() => {
    batchAbortRef.current?.abort();
    const controller = new AbortController();
    batchAbortRef.current = controller;

    const startNow = Date.now();
    revokeAllTileUrls();
    const freshTiles = createInitialTiles(startNow);
    tilesRef.current = freshTiles;
    proposalsRef.current = [];
    dispatchedSlotsRef.current.clear();

    setBatchStartMs(startNow);
    setNowMs(startNow);
    setPreliminaryLabels({});
    setProposals([]);
    setTiles(freshTiles);
    setPlanPhase("loading");
    setPlanError(null);
    setPlanUploadStats({ loaded: 0, total: 0, done: false });
    setRenderUploadStats({ loaded: 0, total: 0, done: false });
    setDirectorStats({ doneCount: 0, elapsedMs: 0, done: false });
    setRenderStartMs(null);
    setRenderFinishedMs(null);
    setFallbackNotice(undefined);

    const excluded = Array.from(excludedGeneIdsRef.current);

    // Upload proof image(s) ONCE in parallel with Flash director planning so all 3
    // render requests send ~1 KB assetId references instead of 3x duplicate uploads!
    const proofAssetIdsPromise = (async () => {
      const [image1AssetId, image2AssetId] = await Promise.all([
        ensureUploadedAsset(master.proofBase64, master.mimeType, {
          signal: controller.signal,
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setRenderUploadStats((prev) => ({
              loaded: Math.max(prev.loaded, loaded),
              total: Math.max(prev.total, total),
              done: prev.done || done,
            }));
          },
        }).catch(() => undefined),
        referenceImage
          ? ensureUploadedAsset(
              referenceImage.proofBase64,
              referenceImage.mimeType,
              { signal: controller.signal }
            ).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      return { image1AssetId, image2AssetId };
    })();

    void (async () => {
      const renderPromises: Promise<void>[] = [];

      try {
        const planReq = {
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
        };

        const planCallbacks = {
          onUploadProgress: (loaded: number, total: number, done: boolean) => {
            if (controller.signal.aborted) return;
            setPlanUploadStats({ loaded, total, done });
          },
          onSeeds: (slots: Array<{ slot: 1 | 2 | 3; preliminaryLabel: string }>) => {
            if (controller.signal.aborted) return;
            const labelMap: Partial<Record<1 | 2 | 3, string>> = {};
            for (const s of slots) {
              labelMap[s.slot] = s.preliminaryLabel;
            }
            setPreliminaryLabels(labelMap);
          },
          onHeartbeat: (elapsedMs: number) => {
            if (controller.signal.aborted) return;
            setDirectorStats((prev) => ({
              ...prev,
              elapsedMs: Math.max(prev.elapsedMs, elapsedMs),
            }));
          },
          onProposal: (proposal: DirectorProposal, elapsedMs: number) => {
            if (controller.signal.aborted) return;
            upsertProposal(proposal);
            setPreliminaryLabels((prev) => ({
              ...prev,
              [proposal.slot]: proposal.label,
            }));
            setDirectorStats((prev) => ({
              doneCount: Math.max(prev.doneCount, dispatchedSlotsRef.current.size + 1),
              elapsedMs: Math.max(prev.elapsedMs, elapsedMs),
              done: false,
            }));

            if (!dispatchedSlotsRef.current.has(proposal.slot)) {
              dispatchedSlotsRef.current.add(proposal.slot);
              renderPromises.push(
                renderCellWithAutoRetry(
                  proposal,
                  controller.signal,
                  proofAssetIdsPromise
                )
              );
            }
          },
        };

        let planRes: Awaited<ReturnType<typeof planDirectorStream>>;
        try {
          planRes = await planDirectorStream(planReq, planCallbacks, controller.signal);
        } catch (firstPlanErr) {
          const canRetryPlan =
            !controller.signal.aborted &&
            !isAbortError(firstPlanErr) &&
            !isUnauthorizedError(firstPlanErr) &&
            dispatchedSlotsRef.current.size === 0 &&
            isRenderError(firstPlanErr) &&
            firstPlanErr.retryable;
          if (!canRetryPlan) {
            throw firstPlanErr;
          }
          planRes = await planDirectorStream(planReq, planCallbacks, controller.signal);
        }

        if (controller.signal.aborted) return;

        const nextProposals = planRes.proposals.slice(0, 3);
        for (const prop of nextProposals) {
          upsertProposal(prop);
          if (!dispatchedSlotsRef.current.has(prop.slot)) {
            dispatchedSlotsRef.current.add(prop.slot);
            renderPromises.push(
              renderCellWithAutoRetry(
                prop,
                controller.signal,
                proofAssetIdsPromise
              )
            );
          }
        }
        setDirectorStats((prev) => ({
          doneCount: nextProposals.length,
          elapsedMs: Math.max(prev.elapsedMs, Date.now() - startNow),
          done: true,
        }));
        setPlanPhase("ready");

        await Promise.allSettled(renderPromises);
        if (!controller.signal.aborted) {
          setRenderFinishedMs(Date.now());
        }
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

  function handleAbortBatch() {
    triggerTactileTick();
    batchAbortRef.current?.abort();
    if (planPhase === "loading") {
      setPlanPhase("aborted");
    }
    for (const slot of [1, 2, 3] as const) {
      if (tilesRef.current[slot].status === "loading") {
        updateTile(slot, (prev) => ({
          ...prev,
          status: "aborted",
          phase: "aborted",
          finishedElapsedMs: Date.now() - prev.startedAtMs,
        }));
      }
    }
    setRenderFinishedMs(Date.now());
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
    let signal = batchAbortRef.current?.signal;
    if (!signal || signal.aborted) {
      const nextController = new AbortController();
      batchAbortRef.current = nextController;
      signal = nextController.signal;
    }

    triggerTactileTick();
    const prevUrl = tileUrlsRef.current[slot];
    if (prevUrl) {
      revokeObjectUrlSafe(prevUrl);
      tileUrlsRef.current[slot] = undefined;
    }
    setRenderFinishedMs(null);
    const singleAssetPromise = Promise.all([
      ensureUploadedAsset(master.proofBase64, master.mimeType, { signal }).catch(
        () => undefined
      ),
      referenceImage
        ? ensureUploadedAsset(
            referenceImage.proofBase64,
            referenceImage.mimeType,
            { signal }
          ).catch(() => undefined)
        : Promise.resolve(undefined),
    ]).then(([image1AssetId, image2AssetId]) => ({
      image1AssetId,
      image2AssetId,
    }));
    void renderCellWithAutoRetry(proposal, signal, singleAssetPromise).finally(
      () => {
        if (signal?.aborted) return;
        const stillLoading = ([1, 2, 3] as const).some(
          (s) => tilesRef.current[s].status === "loading"
        );
        if (!stillLoading) {
          setRenderFinishedMs(Date.now());
        }
      }
    );
  }

  function handleResetPhoto() {
    batchAbortRef.current?.abort();
    revokeAllTileUrls();
    onResetToV1();
  }

  const aspectCss = aspectRatioToCss(master.aspectRatio);

  // Aggregate real telemetry for OLED bar
  const completedCount = ([1, 2, 3] as const).filter(
    (s) => tiles[s].status === "success"
  ).length;
  const anyStreaming = ([1, 2, 3] as const).some(
    (s) => tiles[s].status === "loading" && tiles[s].phase === "streaming"
  );
  const totalStreamedBytes = ([1, 2, 3] as const).reduce(
    (sum, s) => sum + tiles[s].bytesReceived,
    0
  );
  const renderElapsedMs =
    renderStartMs === null
      ? 0
      : (renderFinishedMs ?? nowMs) - renderStartMs;

  const activeUpload =
    renderUploadStats.total > 0 ? renderUploadStats : planUploadStats;

  const telemetryData: TelemetryStageData = {
    uploadLoadedBytes: activeUpload.loaded,
    uploadTotalBytes: activeUpload.total,
    uploadDone: activeUpload.done,
    directorPhase: directorStats.done
      ? "done"
      : planPhase === "loading"
        ? "active"
        : "done",
    directorElapsedMs: directorStats.done
      ? directorStats.elapsedMs
      : Math.max(directorStats.elapsedMs, nowMs - batchStartMs),
    directorDoneCount: directorStats.doneCount,
    directorTotalCount: 3,
    renderPhase:
      planPhase === "aborted"
        ? "aborted"
        : completedCount === 3
          ? "done"
          : anyStreaming
            ? "streaming"
            : renderStartMs !== null
              ? "active"
              : "idle",
    renderElapsedMs,
    renderBytesReceived: totalStreamedBytes,
    renderReferenceHint: "参考 8–15s",
    renderModelLabel: "NB3 显影",
    fallbackNotice,
  };

  // Real progress percentage across 3 cells (each ready cell = +20%, upload = 15%, director = 25%)
  const realProgressPct =
    (activeUpload.done
      ? 15
      : activeUpload.total > 0
        ? Math.min(14, (activeUpload.loaded / activeUpload.total) * 14)
        : 0) +
    (directorStats.done ? 25 : directorStats.doneCount * 7 + (planPhase === "loading" ? 4 : 0)) +
    completedCount * 20 +
    (completedCount < 3 && anyStreaming ? 8 : 0);

  return (
    <main
      hidden={hidden}
      aria-hidden={hidden || undefined}
      className={`darkroom-shell h-[100dvh] w-full overflow-hidden ${
        hidden ? "hidden" : ""
      }`}
    >
      {/* Single-Row Native Navigation Header */}
      <header className="lt-header grid h-12 shrink-0 grid-cols-[auto_1fr_auto] items-center gap-2 px-3">
        <button
          type="button"
          onClick={handleResetPhoto}
          aria-label="返回观片台"
          className="lt-nav-pill flex h-8 cursor-pointer items-center gap-1 px-3 text-[12.5px] font-medium"
        >
          <ArrowLeftIcon size={14} />
          <span>返回</span>
        </button>

        <div className="flex min-w-0 items-center justify-center gap-1.5">
          <h1 className="truncate text-[15px] font-semibold text-[var(--ink-primary)]">
            接触印相
          </h1>
          {batch.scope ? (
            <span className="shrink-0 rounded-full border border-[rgba(228,168,75,0.45)] bg-[rgba(228,168,75,0.12)] px-2 py-0.5 text-[10.5px] text-[var(--accent-amber)]">
              {batch.scope}
            </span>
          ) : null}
        </div>

        <label
          htmlFor={wildSwitchId}
          className={`flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition-colors ${
            batch.mode === "wild"
              ? "lt-pill-amber"
              : "lt-pill text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full transition-colors ${
              batch.mode === "wild"
                ? "bg-[var(--accent-amber)] shadow-[0_0_8px_rgba(228,168,75,0.85)]"
                : "bg-white/25"
            }`}
          />
          <span>野路子</span>
          <input
            id={wildSwitchId}
            type="checkbox"
            {...({ switch: "" } as Record<string, string>)}
            checked={batch.mode === "wild"}
            onChange={(e) =>
              handleToggleWild(e.currentTarget.checked, e.currentTarget)
            }
            aria-label="野路子模式"
            className="sr-only"
          />
        </label>
      </header>

      {/* Slim Darkroom Telemetry Bar */}
      <div className="shrink-0 px-3 pt-2">
        <TelemetryBar
          data={telemetryData}
          active={isBusy}
          onAbort={handleAbortBatch}
          overrideProgressPct={realProgressPct}
        />
      </div>

      {/* Backlit Warm-Ivory 2x2 Lightbox Contact Sheet */}
      <section
        aria-label="四宫格暗房印样灯箱"
        className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-3.5 py-2.5"
      >
        {planPhase === "error" ? (
          <div
            role="alert"
            className="lighttable-mat flex w-full max-w-[380px] flex-col items-center gap-3 p-6 text-center"
          >
            <p className="text-[13.5px] text-[var(--ink-primary)]">
              {planError ?? "小样规划失败"}
            </p>
            <button
              type="button"
              onClick={handleShuffleBatch}
              className="lt-amber-cta flex h-10 cursor-pointer items-center gap-1.5 px-5 text-[13px] font-semibold"
            >
              <RerollIcon size={14} />
              <span>重新摇片</span>
            </button>
          </div>
        ) : (
          <div className="lighttable-sheet w-full max-w-[380px] p-2.5">
            <div className="grid grid-cols-2 gap-2.5">
              {/* Cell 0: Original Reference */}
              <div
                style={{ aspectRatio: aspectCss }}
                className="relative overflow-hidden rounded-[10px] bg-[#161513] shadow-[0_2px_8px_rgba(0,0,0,0.22)]"
              >
                <img
                  src={master.workingObjectUrl}
                  alt="原始底片对照"
                  className="h-full w-full object-cover"
                />
                <span className="pointer-events-none absolute bottom-2 left-2 rounded-full border border-white/15 bg-[#0B0B0D]/76 px-2.5 py-0.5 text-[11px] font-medium text-[#F5F2EB] backdrop-blur-md">
                  原片
                </span>
              </div>

              {/* Cells 01, 02, 03 */}
              {([1, 2, 3] as const).map((slot) => {
                const tile = tiles[slot];
                const proposal = proposals.find((p) => p.slot === slot);
                const slotIndex = formatSlotIndex(slot);
                const cellLabel =
                  proposal?.label ?? preliminaryLabels[slot] ?? "";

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
                      aria-label={`${slotIndex} ${proposal.label}，点击放大精修`}
                      className="group relative cursor-pointer overflow-hidden rounded-[10px] bg-[#161513] text-left shadow-[0_2px_8px_rgba(0,0,0,0.22)] ring-1 ring-black/15 transition-all hover:ring-2 hover:ring-[var(--accent-amber)]"
                    >
                      <img
                        src={tile.objectUrl}
                        alt={`${slotIndex} ${proposal.label}`}
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                      <span className="pointer-events-none absolute bottom-2 left-2 max-w-[88%] truncate rounded-full border border-white/15 bg-[#0B0B0D]/76 px-2.5 py-0.5 text-[11px] font-medium text-[#F5F2EB] backdrop-blur-md">
                        {slotIndex} {proposal.label}
                      </span>
                    </button>
                  );
                }

                if (tile.status === "error" || tile.status === "aborted") {
                  return (
                    <div
                      key={slot}
                      style={{ aspectRatio: aspectCss }}
                      className="relative flex flex-col items-center justify-center gap-2 overflow-hidden rounded-[10px] bg-[#161513] p-2.5 text-center"
                    >
                      {cellLabel ? (
                        <span className="max-w-[85%] truncate rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] text-[var(--ink-muted)]">
                          {slotIndex} {cellLabel}
                        </span>
                      ) : null}
                      <p className="line-clamp-2 text-[11px] leading-snug text-[var(--ink-muted)]">
                        {tile.status === "aborted"
                          ? "已中止显影"
                          : tile.errorMessage ?? "该格显影异常"}
                      </p>
                      {proposal ? (
                        <button
                          type="button"
                          onClick={() => handleRerollSingleCell(slot)}
                          className="lt-pill-amber flex h-7 cursor-pointer items-center gap-1 rounded-full px-3 text-[11px] font-medium"
                        >
                          <RerollIcon size={12} />
                          <span>单格重洗</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleShuffleBatch}
                          className="lt-pill flex h-7 cursor-pointer items-center gap-1 rounded-full px-3 text-[11px]"
                        >
                          <RerollIcon size={12} />
                          <span>重新摇片</span>
                        </button>
                      )}
                    </div>
                  );
                }

                // LOADING state with 0ms gene label + developing ring + live timer
                const cellElapsedSec = Math.max(
                  0,
                  (nowMs - tile.startedAtMs) / 1000
                ).toFixed(1);

                let statusLine = `NB3 显影 ${cellElapsedSec}s`;
                if (tile.phase === "streaming" && tile.bytesReceived > 0) {
                  statusLine = `接收成片流 ${formatStreamBytes(tile.bytesReceived)}`;
                } else if (tile.attempt >= 2) {
                  statusLine = `自动重试 ${cellElapsedSec}s`;
                } else if (tile.phase === "waiting_plan") {
                  statusLine = `构思配方 ${cellElapsedSec}s`;
                } else if (tile.phase === "uploading") {
                  statusLine = `传片中 ${cellElapsedSec}s`;
                }

                return (
                  <div
                    key={slot}
                    style={{ aspectRatio: aspectCss }}
                    aria-busy="true"
                    aria-label={`${slotIndex} 正在显影小样`}
                    className="relative flex flex-col items-center justify-center overflow-hidden rounded-[10px] bg-[#161513] p-2 text-center"
                  >
                    <img
                      src={master.workingObjectUrl}
                      alt=""
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-25 saturate-50"
                    />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/45 via-transparent to-black/80"
                    />

                    {cellLabel ? (
                      <span className="font-optic absolute left-2 top-2 max-w-[82%] truncate rounded-full border border-white/15 bg-[#0B0B0D]/78 px-2 py-0.5 text-[10px] text-[var(--ink-primary)] backdrop-blur-md">
                        {slotIndex} {cellLabel}
                      </span>
                    ) : (
                      <span className="font-optic absolute left-2 top-2 rounded-full bg-[#0B0B0D]/78 px-2 py-0.5 text-[10px] font-semibold text-[var(--accent-amber)]">
                        {slotIndex}
                      </span>
                    )}

                    <div className="relative z-10 flex items-center justify-center">
                      <ShutterApertureSpinner size={46} />
                    </div>

                    <span
                      className={`font-optic absolute bottom-2 left-2 right-2 truncate rounded-full border bg-[#0B0B0D]/82 px-2 py-0.5 text-[9.5px] backdrop-blur-md ${
                        tile.attempt >= 2
                          ? "border-[var(--accent-amber)]/65 text-[var(--accent-amber)]"
                          : "border-white/12 text-[var(--ink-primary)]"
                      }`}
                    >
                      {statusLine}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Bottom Compact Action Dock */}
      <footer className="lt-deck flex shrink-0 items-center justify-between gap-3 px-4 pb-3 pt-2.5">
        <button
          type="button"
          onClick={handleShuffleBatch}
          className="lt-pill-amber flex h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-4 text-[13px] font-medium"
        >
          <RerollIcon size={14} />
          <span>换一批</span>
        </button>

        <p className="min-w-0 truncate text-right text-[11.5px] text-[var(--ink-muted)]">
          点选小样放大精修
        </p>
      </footer>
    </main>
  );
}
