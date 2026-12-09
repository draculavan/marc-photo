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
  planDirector,
  renderDirector,
  setOnUnauthorized,
  verifyPasscode,
  type RenderResult,
} from "./api/client";
import { ContactSheetV2, type ProofTilesMap } from "./components/ContactSheetV2";
import { DrawerD1, type DrawerTab } from "./components/DrawerD1";
import { ApertureIcon } from "./components/Icons";
import { MasterInspectV4 } from "./components/MasterInspectV4";
import { PasscodeGateV0 } from "./components/PasscodeGateV0";
import { ProofBenchV3 } from "./components/ProofBenchV3";
import { ViewfinderV1, type QuadrantPill } from "./components/ViewfinderV1";
import type { ExifMetadata } from "./lib/exif";
import { saveFilmRoll, type FilmRollRecord } from "./lib/history-db";
import {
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

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("底片 Base64 读取失败"));
        return;
      }
      const commaIdx = reader.result.indexOf(",");
      resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error("读取底片数据失败"));
    reader.readAsDataURL(blob);
  });
}

async function restoreMasterFromHistoryBlob(
  image1Blob: Blob,
  exif: ExifMetadata,
  aspectRatio: AspectRatio
): Promise<PreparedMasterImage> {
  const workingObjectUrl = URL.createObjectURL(image1Blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码历史底片"));
      el.src = workingObjectUrl;
    });

    const width = img.naturalWidth || img.width || 1024;
    const height = img.naturalHeight || img.height || 1024;
    const longEdge = Math.max(width, height);
    const previewScale = longEdge > 640 ? 640 / longEdge : 1;
    const previewW = Math.max(1, Math.round(width * previewScale));
    const previewH = Math.max(1, Math.round(height * previewScale));

    const canvas = document.createElement("canvas");
    canvas.width = previewW;
    canvas.height = previewH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error("无法生成历史底片预览");
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, previewW, previewH);

    const previewBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("历史底片预览编码失败"))),
        "image/jpeg",
        0.82
      );
    }).finally(() => {
      canvas.width = 0;
      canvas.height = 0;
    });

    const [workingBase64, previewBase64] = await Promise.all([
      blobToBase64(image1Blob),
      blobToBase64(previewBlob),
    ]);

    return {
      workingBlob: image1Blob,
      workingBase64,
      workingObjectUrl,
      previewBase64,
      mimeType: "image/jpeg",
      width,
      height,
      aspectRatio,
      exif,
    };
  } catch (err) {
    revokeObjectUrlSafe(workingObjectUrl);
    throw err;
  }
}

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

  const v2CounterRef = useRef(0);
  const directAbortRef = useRef<AbortController | null>(null);
  const rollLoadSeqRef = useRef(0);
  const openMasterPickerRef = useRef<(() => void) | null>(null);

  const masterRef = useRef(master);
  masterRef.current = master;
  const referenceRef = useRef(referenceImage);
  referenceRef.current = referenceImage;
  const v4Ref = useRef(v4State);
  v4Ref.current = v4State;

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

  async function handleSurgicalSubmit(instruction: string) {
    const currentMaster = masterRef.current;
    if (!currentMaster || directRenderBusy) return;

    const currentRef = referenceRef.current;
    directAbortRef.current?.abort();
    const controller = new AbortController();
    directAbortRef.current = controller;

    setDirectRenderBusy(true);
    setDirectRenderText("正在规划精确手术直修…");
    setV1Notice(null);

    const wakeLock = await acquireWakeLock();

    try {
      const planRes = await planDirector(
        {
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
        controller.signal
      );

      if (controller.signal.aborted) return;
      const proposal = planRes.proposals[0];
      if (!proposal) {
        throw new Error("未生成直修导演指令，请重试");
      }

      setDirectRenderText("正在基于 00 RAW 直修 2K 母版…");

      const result = await renderDirector(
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
        err instanceof Error && err.message ? err.message : "直修失败，请重试"
      );
    } finally {
      setDirectRenderBusy(false);
      setDirectRenderText("");
      await releaseWakeLock(wakeLock);
    }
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
    directAbortRef.current?.abort();
    const controller = new AbortController();
    directAbortRef.current = controller;

    setDirectRenderBusy(true);
    setDirectRenderText(`正在适配配方「${recipe.name}」…`);
    setV1Notice(null);

    const wakeLock = await acquireWakeLock();

    try {
      const planRes = await planDirector(
        {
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
        controller.signal
      );

      if (controller.signal.aborted) return;
      const proposal = planRes.proposals[0];
      if (!proposal) {
        throw new Error("配方适配失败，请重试");
      }

      setDirectRenderText(`正在一步冲印「${recipe.name}」2K 母版…`);

      const result = await renderDirector(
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
        err instanceof Error && err.message
          ? err.message
          : "配方直出失败，请重试"
      );
    } finally {
      setDirectRenderBusy(false);
      setDirectRenderText("");
      await releaseWakeLock(wakeLock);
    }
  }

  async function handleOpenRollFromDrawer(roll: FilmRollRecord) {
    setDrawerOpen(false);
    directAbortRef.current?.abort();
    const seq = ++rollLoadSeqRef.current;

    const hasImage1 =
      roll.image1Blob instanceof Blob && roll.image1Blob.size > 0;

    let restoredMaster: PreparedMasterImage | null = null;
    if (hasImage1) {
      try {
        restoredMaster = await restoreMasterFromHistoryBlob(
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
              className="inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-[var(--accent-red)]"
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
  const showV1 = !canRenderV4 && (view === "V1" || !master);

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

      {/* Direct 2K Render Progress Overlay (V1 Surgical / D1 Recipe 1-Step) */}
      {directRenderBusy ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-[#0B0B0C]/82 px-6 text-center backdrop-blur-xs"
        >
          <ApertureIcon
            size={30}
            className="animate-spin text-[var(--accent-amber)]"
          />
          <p className="font-optic text-[11px] tracking-[0.18em] text-[var(--accent-amber)] uppercase">
            DARKROOM DIRECT · 2K
          </p>
          <p className="text-[13px] text-[var(--ink-primary)]">
            {directRenderText || "正在基于 00 RAW 冲印 2K 成片…"}
          </p>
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
