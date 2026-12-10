import { useEffect, useRef, useState } from "react";
import type {
  AspectRatio,
  DirectorProposal,
  RecipeRecord,
  ReferenceRole,
} from "../shared/contracts";
import {
  clearStoredPasscode,
  getStoredPasscode,
  isAbortError,
  isUnauthorizedError,
  planDirectorStream,
  renderDirectorStream,
  setOnUnauthorized,
  verifyPasscode,
  type RenderResult,
} from "./api/client";
import { ContactSheetV2, type ProofTilesMap } from "./components/ContactSheetV2";
import { DrawerD1, type DrawerTab } from "./components/DrawerD1";
import { ShutterApertureSpinner } from "./components/HardwareBezel";
import { MasterInspectV4 } from "./components/MasterInspectV4";
import { PasscodeGateV0 } from "./components/PasscodeGateV0";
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

type AuthPhase = "checking" | "locked" | "unlocked";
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
  const [authPhase, setAuthPhase] = useState<AuthPhase>(() =>
    getStoredPasscode() ? "checking" : "locked"
  );
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const authPhaseRef = useRef<AuthPhase>(authPhase);
  authPhaseRef.current = authPhase;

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

  useEffect(() => {
    setOnUnauthorized(() => {
      if (authPhaseRef.current === "unlocked") {
        setLockNotice("暗房口令已失效，请重新解锁");
      }
      resetDarkroomSession();
      setAuthPhase("locked");
    });
    return () => {
      setOnUnauthorized(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const stored = getStoredPasscode().trim();
    if (!stored) {
      setAuthPhase("locked");
      return;
    }

    const controller = new AbortController();

    verifyPasscode(stored, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) {
          setLockNotice(null);
          setAuthPhase("unlocked");
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedError(err)) {
          setLockNotice("已保存口令失效，请重新解锁");
        } else {
          setLockNotice("暗房连接异常，请重新验证口令");
        }
        setAuthPhase("locked");
      });

    return () => {
      controller.abort();
    };
  }, []);

  // Final cleanup on App unmount
  useEffect(() => {
    return () => {
      directAbortRef.current?.abort();
      revokeSessionMediaUrls();
    };
  }, []);

  function handleLockDarkroom() {
    clearStoredPasscode();
    resetDarkroomSession();
    setLockNotice(null);
    setAuthPhase("locked");
  }

  function handleOpenDrawer(tab: DrawerTab = "recipes") {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }

  function handleMasterLoaded(nextMaster: PreparedMasterImage) {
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
    setV2Session(null);
    setV3State(null);
    setV1Notice(null);
    setMaster(nextMaster);
    setView("V1");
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
    saveToDb = true
  ) {
    if (
      v4Ref.current &&
      v4Ref.current.result.objectUrl !== result.objectUrl
    ) {
      revokeObjectUrlSafe(v4Ref.current.result.objectUrl);
    }
    setV2Session(null);
    setV3State(null);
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
    commitV4Master(
      masterRef.current,
      payload.result,
      payload.proposal,
      masterRef.current.aspectRatio,
      masterRef.current.exif,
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
    });

    const wakeLock = await acquireWakeLock();

    try {
      const planRes = await planDirectorStream(
        planReq,
        {
          onUploadProgress: (loaded, total, done) => {
            if (controller.signal.aborted) return;
            setDirectTelemetry((prev) => ({
              ...prev,
              uploadLoadedBytes: loaded,
              uploadTotalBytes: total,
              uploadDone: done,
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

      const renderStart = Date.now();
      directRenderStartRef.current = renderStart;
      setDirectRenderText(renderTitleText);
      setDirectTelemetry((prev) => ({
        ...prev,
        uploadLoadedBytes: 0,
        uploadTotalBytes: 0,
        uploadDone: false,
        directorPhase: "done",
        directorElapsedMs: renderStart - directDirectorStartRef.current,
        renderPhase: "active",
        renderElapsedMs: 0,
        renderBytesReceived: 0,
      }));

      // Master Origin Rule: ALWAYS target turn-0 Image 1 (`currentMaster.workingBase64`)
      const result = await renderDirectorStream(
        {
          compiledPrompt: proposal.compiledPrompt,
          aspectRatio: currentMaster.aspectRatio,
          tier: "2K",
          image1Base64: currentMaster.workingBase64,
          image1MimeType: currentMaster.mimeType,
          ...(currentRef
            ? {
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
              uploadLoadedBytes: loaded,
              uploadTotalBytes: total,
              uploadDone: done,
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
      renderTitleText: "正在基于 00 RAW 直修 2K 母版…",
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
      model: roll.tier === "1K" ? "gemini-3.1-flash-image" : "gemini-3-pro-image",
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

  if (authPhase === "checking") {
    return (
      <main className="darkroom-shell flex-1 items-center justify-center px-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="leica-led-red inline-block h-2.5 w-2.5 animate-pulse rounded-full"
            />
            <span className="font-optic text-[11px] tracking-[0.22em] text-[var(--ink-primary)] uppercase">
              MARC PHOTO · DARKROOM
            </span>
          </div>
          <p className="font-optic text-[11px] tracking-[0.14em] text-[var(--ink-muted)]">
            VERIFYING PASSCODE…
          </p>
        </div>
      </main>
    );
  }

  if (authPhase === "locked") {
    return (
      <PasscodeGateV0
        initialNotice={lockNotice}
        onUnlocked={() => {
          setLockNotice(null);
          setAuthPhase("unlocked");
        }}
      />
    );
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
          onReferenceLoaded={handleReferenceLoaded}
          onReferenceRoleChange={setReferenceRole}
          onClearReference={handleClearReference}
          onStartBlindPick={handleStartBlindPick}
          onLockDarkroom={handleLockDarkroom}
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
            <p className="font-optic text-[11px] tracking-[0.16em] text-[var(--accent-amber)] uppercase">
              LOADING FILM ROLL…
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
          onContinueRefine={handleContinueRefineFromV4}
          onNextPhoto={() => {
            triggerTactileTick();
            resetDarkroomSession();
          }}
          onLockDarkroom={handleLockDarkroom}
          onOpenDrawer={handleOpenDrawer}
        />
      ) : null}

      {!showV1 && !canRenderV4 && master ? (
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
              onMasterPrinted={handleMasterPrinted}
            />
          ) : null}
        </>
      ) : null}

      {/* Direct 2K Anti-Blackbox Telemetry Overlay (V1 Surgical / D1 Recipe 1-Step) */}
      {directRenderBusy ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-4 bg-[#09090B]/86 px-5 text-center backdrop-blur-xs"
        >
          <ShutterApertureSpinner size={64} />
          <p className="font-optic text-[11px] tracking-[0.18em] text-[var(--accent-amber)] uppercase">
            DARKROOM DIRECT · 2K · 00 RAW ORIGIN
          </p>
          <p className="text-[13px] text-[var(--ink-primary)]">
            {directRenderText || "正在基于 00 RAW 冲印 2K 成片…"}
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
