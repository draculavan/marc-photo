import { useEffect, useRef, useState } from "react";
import type {
  AspectRatio,
  DirectorProposal,
  RecipeRecord,
  ReferenceRole,
} from "../shared/contracts";
import {
  ensureUploadedAsset,
  isAbortError,
  isUnauthorizedError,
  planDirectorStream,
  preloadUploadedAsset,
  renderDirectorStream,
  type RenderResult,
} from "./api/client";
import { ContactSheetV2, type ProofTilesMap } from "./components/ContactSheetV2";
import { DrawerD1, type DrawerTab } from "./components/DrawerD1";
import { ShutterApertureSpinner } from "./components/HardwareBezel";
import { MasterInspectV4 } from "./components/MasterInspectV4";
import { ProofBenchV3 } from "./components/ProofBenchV3";
import { TelemetryBar, type TelemetryStageData } from "./components/TelemetryBar";
import { ViewfinderV1, type QuadrantPill } from "./components/ViewfinderV1";
import type { ExifMetadata } from "./lib/exif";
import { saveFilmRoll, type FilmRollRecord } from "./lib/history-db";
import {
  restoreMasterFromBlob,
  revokeObjectUrlSafe,
  type PreparedMasterImage,
  type PreparedReferenceImage,
} from "./lib/image-pipeline";
import { acquireWakeLock, releaseWakeLock } from "./lib/share";
import { triggerTactileTick } from "./lib/tactile";

type DarkroomView = "V1" | "V2" | "V3" | "V4";

interface V2Session {
  key: number;
  initialScope?: string;
}

interface V3State {
  proposals: DirectorProposal[];
  initialSlot: 1 | 2 | 3;
  tiles?: ProofTilesMap;
  singleProofUrl?: string;
}

interface V4State {
  result: RenderResult;
  proposal: DirectorProposal | null;
  aspectRatio: AspectRatio;
  exif?: ExifMetadata;
}

const INITIAL_TELEMETRY: TelemetryStageData = {
  uploadLoadedBytes: 0,
  uploadTotalBytes: 0,
  uploadDone: false,
  directorPhase: "idle",
  directorElapsedMs: 0,
  renderPhase: "idle",
  renderElapsedMs: 0,
  renderBytesReceived: 0,
};

export function App() {
  const [view, setView] = useState<DarkroomView>("V1");
  const [master, setMaster] = useState<PreparedMasterImage | null>(null);
  const [referenceImage, setReferenceImage] =
    useState<PreparedReferenceImage | null>(null);
  const [referenceRole, setReferenceRole] = useState<ReferenceRole>("tone_color");

  const [v2Session, setV2Session] = useState<V2Session | null>(null);
  const [v3State, setV3State] = useState<V3State | null>(null);
  const [v4State, setV4State] = useState<V4State | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("recipes");
  const [v1Notice, setV1Notice] = useState<string | null>(null);

  const [directRenderBusy, setDirectRenderBusy] = useState(false);
  const [directRenderText, setDirectRenderText] = useState("");
  const [restoringRoll, setRestoringRoll] = useState(false);
  const [directTelemetry, setDirectTelemetry] =
    useState<TelemetryStageData>(INITIAL_TELEMETRY);
  const [directNowMs, setDirectNowMs] = useState<number>(() => Date.now());

  const v2CounterRef = useRef(0);
  const directAbortRef = useRef<AbortController | null>(null);
  const directDirectorStartRef = useRef(0);
  const directRenderStartRef = useRef(0);
  const rollLoadSeqRef = useRef(0);
  const v4OpenedFromEmptyRef = useRef(false);
  const openMasterPickerRef = useRef<(() => void) | null>(null);

  const masterRef = useRef(master);
  masterRef.current = master;
  const referenceRef = useRef(referenceImage);
  referenceRef.current = referenceImage;
  const v4Ref = useRef(v4State);
  v4Ref.current = v4State;

  useEffect(() => {
    if (!directRenderBusy) return;
    const timer = window.setInterval(() => {
      setDirectNowMs(Date.now());
    }, 100);
    return () => {
      window.clearInterval(timer);
    };
  }, [directRenderBusy]);

  function revokeSessionMediaUrls() {
    if (masterRef.current) {
      revokeObjectUrlSafe(masterRef.current.workingObjectUrl);
    }
    if (referenceRef.current) {
      revokeObjectUrlSafe(referenceRef.current.workingObjectUrl);
    }
    if (v4Ref.current) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
    }
  }

  function resetDarkroomSession() {
    directAbortRef.current?.abort();
    rollLoadSeqRef.current += 1;
    v4OpenedFromEmptyRef.current = false;
    revokeSessionMediaUrls();
    setMaster(null);
    setReferenceImage(null);
    setReferenceRole("tone_color");
    setV2Session(null);
    setV3State(null);
    setV4State(null);
    setDrawerOpen(false);
    setV1Notice(null);
    setDirectRenderBusy(false);
    setDirectRenderText("");
    setDirectTelemetry(INITIAL_TELEMETRY);
    setView("V1");
  }

  function persistRollAsync(
    sourceMaster: PreparedMasterImage,
    result: RenderResult,
    proposal: DirectorProposal
  ) {
    const record: FilmRollRecord = {
      id:
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `roll-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
      label: proposal.label,
      tier: result.tier,
      aspectRatio: sourceMaster.aspectRatio,
      masterBlob: result.blob,
      image1Blob: sourceMaster.workingBlob,
      exif: sourceMaster.exif,
      proposal,
    };

    void saveFilmRoll(record).catch(() => {
      // Non-blocking: private mode or IndexedDB quota limits must not interrupt V4 preview
    });
  }

  // Final cleanup on App unmount
  useEffect(() => {
    return () => {
      directAbortRef.current?.abort();
      revokeSessionMediaUrls();
    };
  }, []);

  function handleOpenDrawer(tab: DrawerTab = "recipes") {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }

  function handleMasterLoaded(nextMaster: PreparedMasterImage, autoScope?: QuadrantPill) {
    if (
      masterRef.current &&
      masterRef.current.workingObjectUrl !== nextMaster.workingObjectUrl
    ) {
      revokeObjectUrlSafe(masterRef.current.workingObjectUrl);
    }
    if (v4Ref.current) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
      setV4State(null);
    }
    v4OpenedFromEmptyRef.current = false;
    setV2Session(null);
    setV3State(null);
    setV1Notice(null);
    setMaster(nextMaster);
    preloadUploadedAsset(nextMaster.proofBase64, nextMaster.mimeType);

    if (autoScope && !directRenderBusy) {
      v2CounterRef.current += 1;
      setV2Session({
        key: v2CounterRef.current,
        initialScope: autoScope,
      });
      setView("V2");
    } else {
      setView("V1");
    }
  }

  function handleReferenceLoaded(nextRef: PreparedReferenceImage) {
    if (
      referenceRef.current &&
      referenceRef.current.workingObjectUrl !== nextRef.workingObjectUrl
    ) {
      revokeObjectUrlSafe(referenceRef.current.workingObjectUrl);
    }
    setReferenceImage(nextRef);
  }

  function handleClearReference() {
    if (referenceRef.current) {
      revokeObjectUrlSafe(referenceRef.current.workingObjectUrl);
    }
    setReferenceImage(null);
  }

  function handleStartBlindPick(scope?: QuadrantPill) {
    if (!master || directRenderBusy) return;
    if (v4Ref.current) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
      setV4State(null);
    }
    v4OpenedFromEmptyRef.current = false;
    v2CounterRef.current += 1;
    setV1Notice(null);
    setV3State(null);
    setV2Session({
      key: v2CounterRef.current,
      initialScope: scope,
    });
    setView("V2");
  }

  function handleSelectProofFromV2(
    slot: 1 | 2 | 3,
    proposals: DirectorProposal[],
    tiles: ProofTilesMap
  ) {
    setV3State({
      proposals,
      initialSlot: slot,
      tiles,
    });
    setView("V3");
  }

  function handleV2TilesUpdated(
    proposals: DirectorProposal[],
    tiles: ProofTilesMap
  ) {
    setV3State((prev) => {
      if (!prev || prev.proposals.length <= 1) {
        return prev;
      }
      return {
        ...prev,
        proposals: proposals.length > 0 ? proposals : prev.proposals,
        tiles,
      };
    });
  }

  function commitV4Master(
    sourceMaster: PreparedMasterImage | null,
    result: RenderResult,
    proposal: DirectorProposal | null,
    aspectRatio: AspectRatio,
    exif?: ExifMetadata,
    saveToDb = true,
    preserveSession = false
  ) {
    if (
      v4Ref.current &&
      v4Ref.current.result.objectUrl !== result.objectUrl
    ) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
    }
    if (!preserveSession) {
      setV2Session(null);
      setV3State(null);
    } else {
      setV3State((prev) => {
        if (prev && prev.proposals.length === 1 && proposal) {
          return {
            proposals: [proposal],
            initialSlot: proposal.slot,
            singleProofUrl: result.objectUrl,
          };
        }
        return prev;
      });
    }
    setV4State({
      result,
      proposal,
      aspectRatio,
      exif,
    });
    setView("V4");

    if (saveToDb && sourceMaster && proposal) {
      persistRollAsync(sourceMaster, result, proposal);
    }
  }

  function handleMasterPrinted(payload: {
    result: RenderResult;
    proposal: DirectorProposal;
  }) {
    if (!masterRef.current) return;
    v4OpenedFromEmptyRef.current = false;
    commitV4Master(
      masterRef.current,
      payload.result,
      payload.proposal,
      masterRef.current.aspectRatio,
      masterRef.current.exif,
      true,
      true
    );
  }

  function handleAbortDirectRender() {
    triggerTactileTick();
    directAbortRef.current?.abort();
    setDirectRenderBusy(false);
    setDirectRenderText("");
    setV1Notice("已中止本次冲印");
  }

  async function runDirect2kStream(params: {
    currentMaster: PreparedMasterImage;
    currentRef: PreparedReferenceImage | null;
    titleText: string;
    renderTitleText: string;
    planReq: Parameters<typeof planDirectorStream>[0];
    failFallback: string;
  }) {
    const {
      currentMaster,
      currentRef,
      titleText,
      renderTitleText,
      planReq,
      failFallback,
    } = params;

    directAbortRef.current?.abort();
    const controller = new AbortController();
    directAbortRef.current = controller;

    const startNow = Date.now();
    directDirectorStartRef.current = startNow;
    directRenderStartRef.current = startNow;
    setDirectNowMs(startNow);
    setDirectRenderBusy(true);
    setDirectRenderText(titleText);
    setV1Notice(null);
    setDirectTelemetry({
      uploadLoadedBytes: 0,
      uploadTotalBytes: 0,
      uploadDone: false,
      directorPhase: "active",
      directorElapsedMs: 0,
      renderPhase: "idle",
      renderElapsedMs: 0,
      renderBytesReceived: 0,
      renderReferenceHint: "参考 14–24s",
      renderModelLabel: "NB3 显影",
    });

    const wakeLock = await acquireWakeLock();

    try {
      // Upload working master in parallel with Flash planning so 2K render starts with 0s upload delay
      const workingAssetsPromise = Promise.all([
        ensureUploadedAsset(currentMaster.workingBase64, currentMaster.mimeType, {
          signal: controller.signal,
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: Math.max(prev.uploadLoadedBytes, loaded),
              uploadTotalBytes: Math.max(prev.uploadTotalBytes, total),
              uploadDone: prev.uploadDone || done,
            }));
          },
        }).catch(() => undefined),
        currentRef
          ? ensureUploadedAsset(
              currentRef.workingBase64,
              currentRef.mimeType,
              { signal: controller.signal }
            ).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);

      const planRes = await planDirectorStream(
        planReq,
        {
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: Math.max(prev.uploadLoadedBytes, loaded),
              uploadTotalBytes: Math.max(prev.uploadTotalBytes, total),
              uploadDone: prev.uploadDone || done,
              directorElapsedMs: Date.now() - directDirectorStartRef.current,
            }));
          },
          onHeartbeat: (elapsedMs) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              directorElapsedMs: Math.max(prev.directorElapsedMs, elapsedMs),
            }));
          },
        },
        controller.signal
      );

      if (controller.signal.aborted) return;
      const proposal = planRes.proposals[0];
      if (!proposal) {
        throw new Error("未生成导演指令，请重试");
      }

      const [workingImage1AssetId, workingImage2AssetId] =
        await workingAssetsPromise;
      if (controller.signal.aborted) return;

      const renderStart = Date.now();
      directRenderStartRef.current = renderStart;
      setDirectRenderText(renderTitleText);
      setDirectTelemetry((prev) => ({
        ...prev,
        uploadDone: Boolean(workingImage1AssetId),
        directorPhase: "done",
        directorElapsedMs: renderStart - directDirectorStartRef.current,
        renderPhase: "active",
        renderElapsedMs: 0,
        renderBytesReceived: 0,
      }));

      // Master Origin Rule: ALWAYS target turn-0 Image 1 (`currentMaster.workingBase64` via cached assetId)
      const result = await renderDirectorStream(
        {
          compiledPrompt: proposal.compiledPrompt,
          aspectRatio: currentMaster.aspectRatio,
          tier: "2K",
          delivery: "binary_result",
          image1AssetId: workingImage1AssetId,
          image1Base64: currentMaster.workingBase64,
          image1MimeType: currentMaster.mimeType,
          ...(currentRef
            ? {
                image2AssetId: workingImage2AssetId,
                image2Base64: currentRef.workingBase64,
                image2MimeType: currentRef.mimeType,
              }
            : {}),
        },
        {
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: Math.max(prev.uploadLoadedBytes, loaded),
              uploadTotalBytes: Math.max(prev.uploadTotalBytes, total),
              uploadDone: prev.uploadDone || done,
              renderElapsedMs: Date.now() - directRenderStartRef.current,
            }));
          },
          onProgress: (ev) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              renderPhase: ev.phase === "streaming" ? "streaming" : "active",
              renderElapsedMs: Math.max(
                ev.elapsedMs,
                Date.now() - directRenderStartRef.current
              ),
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
      v4OpenedFromEmptyRef.current = false;
      commitV4Master(
        currentMaster,
        result,
        proposal,
        currentMaster.aspectRatio,
        currentMaster.exif,
        true
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        isAbortError(err) ||
        isUnauthorizedError(err)
      ) {
        return;
      }
      setV1Notice(
        err instanceof Error && err.message ? err.message : failFallback
      );
    } finally {
      setDirectRenderBusy(false);
      setDirectRenderText("");
      await releaseWakeLock(wakeLock);
    }
  }

  async function handleSurgicalSubmit(instruction: string) {
    const currentMaster = masterRef.current;
    if (!currentMaster || directRenderBusy) return;

    const currentRef = referenceRef.current;
    await runDirect2kStream({
      currentMaster,
      currentRef,
      titleText: "正在规划精确手术直修…",
      renderTitleText: "正在基于原片直修 2K 成片…",
      failFallback: "直修失败，请重试",
      planReq: {
        mode: "surgical",
        surgicalInstruction: instruction,
        aspectRatio: currentMaster.aspectRatio,
        image1PreviewBase64: currentMaster.previewBase64,
        image1MimeType: currentMaster.mimeType,
        ...(currentRef
          ? {
              image2PreviewBase64: currentRef.previewBase64,
              image2MimeType: currentRef.mimeType,
              image2Role: referenceRole,
            }
          : {}),
      },
    });
  }

  function handleRequirePhotoFromDrawer() {
    setDrawerOpen(false);
    setView("V1");
    setV1Notice("请先选择相册原片，再应用暗房配方");
    openMasterPickerRef.current?.();
  }

  async function handleSelectRecipeFromDrawer(recipe: RecipeRecord) {
    const currentMaster = masterRef.current;
    if (!currentMaster) {
      handleRequirePhotoFromDrawer();
      return;
    }
    if (directRenderBusy) return;

    setDrawerOpen(false);
    const currentRef = referenceRef.current;
    await runDirect2kStream({
      currentMaster,
      currentRef,
      titleText: `正在适配配方「${recipe.name}」…`,
      renderTitleText: `正在一步冲印「${recipe.name}」2K 母版…`,
      failFallback: "配方直出失败，请重试",
      planReq: {
        mode: "recipe",
        recipe: {
          id: recipe.id,
          name: recipe.name,
          genes: recipe.genes,
          compiledPrompt: recipe.compiledPrompt,
          label: recipe.label,
          carrier: recipe.carrier,
        },
        aspectRatio: currentMaster.aspectRatio,
        image1PreviewBase64: currentMaster.previewBase64,
        image1MimeType: currentMaster.mimeType,
        ...(currentRef
          ? {
              image2PreviewBase64: currentRef.previewBase64,
              image2MimeType: currentRef.mimeType,
              image2Role: referenceRole,
            }
          : {}),
      },
    });
  }

  async function handleOpenRollFromDrawer(roll: FilmRollRecord) {
    setDrawerOpen(false);
    directAbortRef.current?.abort();
    const seq = ++rollLoadSeqRef.current;
    v4OpenedFromEmptyRef.current = !masterRef.current;

    // Clear any stale V4 master immediately so premature taps cannot act on the previous roll
    if (v4Ref.current) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
      setV4State(null);
    }
    setV2Session(null);
    setV3State(null);
    setRestoringRoll(true);
    setView("V4");

    const hasImage1 =
      roll.image1Blob instanceof Blob && roll.image1Blob.size > 0;

    let restoredMaster: PreparedMasterImage | null = null;
    if (hasImage1) {
      try {
        restoredMaster = await restoreMasterFromBlob(
          roll.image1Blob,
          roll.exif,
          roll.aspectRatio
        );
      } catch {
        restoredMaster = null;
      }
    }

    if (rollLoadSeqRef.current !== seq) {
      if (restoredMaster) {
        revokeObjectUrlSafe(restoredMaster.workingObjectUrl);
      }
      return;
    }

    if (masterRef.current) {
      revokeObjectUrlSafe(masterRef.current.workingObjectUrl);
    }
    handleClearReference();
    setReferenceRole("tone_color");
    setMaster(restoredMaster);
    setV1Notice(null);
    setRestoringRoll(false);

    const masterUrl = URL.createObjectURL(roll.masterBlob);
    const result: RenderResult = {
      objectUrl: masterUrl,
      blob: roll.masterBlob,
      mimeType: roll.masterBlob.type || "image/jpeg",
      model: "gemini-nano-banana-3",
      tier: roll.tier,
      aspectRatio: roll.aspectRatio,
    };

    commitV4Master(
      restoredMaster,
      result,
      roll.proposal ?? null,
      roll.aspectRatio,
      roll.exif,
      false
    );
  }

  function handleContinueRefineFromV4() {
    if (!v4State || !v4State.proposal || !master) return;
    triggerTactileTick();
    setV3State({
      proposals: [v4State.proposal],
      initialSlot: v4State.proposal.slot,
      singleProofUrl: v4State.result.objectUrl,
    });
    setView("V3");
  }

  const canRenderV4 = view === "V4" && v4State !== null;
  const isRestoringV4 = view === "V4" && v4State === null && restoringRoll;
  const showV1 = !canRenderV4 && !isRestoringV4 && (view === "V1" || !master);

  const liveDirectTelemetry: TelemetryStageData = {
    ...directTelemetry,
    directorElapsedMs:
      directTelemetry.directorPhase === "active"
        ? Math.max(
            directTelemetry.directorElapsedMs,
            directNowMs - directDirectorStartRef.current
          )
        : directTelemetry.directorElapsedMs,
    renderElapsedMs:
      directTelemetry.renderPhase === "active" ||
      directTelemetry.renderPhase === "streaming"
        ? Math.max(
            directTelemetry.renderElapsedMs,
            directNowMs - directRenderStartRef.current
          )
        : directTelemetry.renderElapsedMs,
  };

  return (
    <>
      {showV1 ? (
        <ViewfinderV1
          master={master}
          referenceImage={referenceImage}
          referenceRole={referenceRole}
          onMasterLoaded={handleMasterLoaded}
          onClearMaster={resetDarkroomSession}
          onOpenRoll={(roll) => void handleOpenRollFromDrawer(roll)}
          onReferenceLoaded={handleReferenceLoaded}
          onReferenceRoleChange={setReferenceRole}
          onClearReference={handleClearReference}
          onStartBlindPick={handleStartBlindPick}
          onOpenDrawer={handleOpenDrawer}
          onOpenRecipesDrawer={() => handleOpenDrawer("recipes")}
          onSurgicalSubmit={(instruction) => void handleSurgicalSubmit(instruction)}
          surgicalBusy={directRenderBusy}
          externalNotice={v1Notice}
          onDismissExternalNotice={() => setV1Notice(null)}
          openMasterPickerRef={openMasterPickerRef}
        />
      ) : null}

      {isRestoringV4 ? (
        <main className="darkroom-shell flex-1 items-center justify-center px-6">
          <div className="flex flex-col items-center gap-3 text-center">
            <ShutterApertureSpinner size={48} />
            <p className="text-[12.5px] text-[var(--accent-amber)]">
              正在展开胶卷成片…
            </p>
          </div>
        </main>
      ) : null}

      {canRenderV4 && v4State ? (
        <MasterInspectV4
          masterUrl={v4State.result.objectUrl}
          masterBlob={v4State.result.blob}
          tier={v4State.result.tier}
          aspectRatio={v4State.aspectRatio}
          rawUrl={master?.workingObjectUrl ?? null}
          exif={v4State.exif ?? master?.exif}
          proposal={v4State.proposal}
          canContinueRefine={Boolean(master && v4State.proposal)}
          onBack={() => {
            if (v3State) {
              setView("V3");
            } else if (v2Session) {
              setView("V2");
            } else if (v4OpenedFromEmptyRef.current) {
              resetDarkroomSession();
            } else {
              setView("V1");
            }
          }}
          onContinueRefine={handleContinueRefineFromV4}
          onNextPhoto={() => {
            triggerTactileTick();
            resetDarkroomSession();
          }}
        />
      ) : null}

      {!showV1 && master ? (
        <>
          {v2Session ? (
            <ContactSheetV2
              key={v2Session.key}
              master={master}
              referenceImage={referenceImage}
              referenceRole={referenceRole}
              initialScope={v2Session.initialScope}
              hidden={view !== "V2"}
              onResetToV1={() => {
                setV2Session(null);
                setV3State(null);
                setView("V1");
              }}
              onSelectProof={handleSelectProofFromV2}
              onTilesUpdated={handleV2TilesUpdated}
            />
          ) : null}

          {view === "V3" && v3State ? (
            <ProofBenchV3
              master={master}
              referenceImage={referenceImage}
              referenceRole={referenceRole}
              proposals={v3State.proposals}
              initialSlot={v3State.initialSlot}
              proofTiles={v3State.tiles}
              singleProofUrl={v3State.singleProofUrl}
              onBackToContactSheet={
                v3State.proposals.length > 1
                  ? () => {
                      setV3State(null);
                      setView("V2");
                    }
                  : undefined
              }
              onBackToMaster={
                v3State.proposals.length === 1 && v4State
                  ? () => {
                      setV3State(null);
                      setView("V4");
                    }
                  : undefined
              }
              onBackToViewfinder={() => {
                setV3State(null);
                setView("V1");
              }}
              onMasterPrinted={handleMasterPrinted}
            />
          ) : null}
        </>
      ) : null}

      {/* Direct 2K Anti-Blackbox Telemetry Overlay */}
      {directRenderBusy ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-[#0B0B0D]/88 px-5 text-center backdrop-blur-sm"
        >
          <ShutterApertureSpinner size={60} />
          <p className="font-optic text-[11.5px] tracking-[0.14em] text-[var(--accent-amber)] uppercase">
            DARKROOM DIRECT · 2K · NB3
          </p>
          <p className="text-[13px] text-[var(--ink-primary)]">
            {directRenderText || "正在基于原片冲印 2K 成片…"}
          </p>
          <div className="w-full max-w-[360px]">
            <TelemetryBar
              data={liveDirectTelemetry}
              active={true}
              onAbort={handleAbortDirectRender}
            />
          </div>
        </div>
      ) : null}

      {/* D1 Half-Screen Drawer: Cloud Recipes & Local 20-Roll History */}
      <DrawerD1
        open={drawerOpen}
        initialTab={drawerTab}
        hasActiveMaster={Boolean(master)}
        onClose={() => setDrawerOpen(false)}
        onSelectRecipe={(recipe) => void handleSelectRecipeFromDrawer(recipe)}
        onRequirePhoto={handleRequirePhotoFromDrawer}
        onOpenRoll={(roll) => void handleOpenRollFromDrawer(roll)}
      />
    </>
  );
}
