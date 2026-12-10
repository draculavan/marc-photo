export type AspectRatio =
  | "1:1"
  | "2:3"
  | "3:2"
  | "3:4"
  | "4:3"
  | "9:16"
  | "16:9";

export type PlanMode = "balanced" | "wild" | "refine" | "surgical" | "recipe";

export type ReferenceRole =
  | "tone_color"
  | "material_wardrobe"
  | "composite";

export type TweakPillId =
  | "deeper_shadows"
  | "softer_highlights"
  | "finer_grain"
  | "lock_framing"
  | "borrow_element";

export type RenderTier = "1K" | "2K" | "4K";

export type Carrier = "film" | "digital" | "print";

export type GeneTier = "classic" | "tail";

export interface PlanRequest {
  mode: PlanMode;
  scope?: string;
  aspectRatio: AspectRatio;
  image1PreviewBase64?: string;
  image1AssetId?: string;
  image1MimeType: "image/jpeg" | "image/png";
  image2PreviewBase64?: string;
  image2AssetId?: string;
  image2MimeType?: "image/jpeg" | "image/png";
  image2Role?: ReferenceRole;
  excludedGeneIds?: string[];
  baseProposal?: DirectorProposal;
  tweakPills?: TweakPillId[];
  borrowedProposal?: DirectorProposal;
  userInstruction?: string;
  surgicalInstruction?: string;
  recipe?: Pick<
    RecipeRecord,
    "id" | "name" | "genes" | "compiledPrompt" | "label" | "carrier"
  >;
}

export interface GeneTriad {
  tone_skeleton: {
    id: string;
    label: string;
    cue: string;
    tier: GeneTier;
    family: string;
  };
  color_topology: {
    id: string;
    label: string;
    cue: string;
    tier: GeneTier;
    family: string;
  };
  light_physics: {
    id: string;
    label: string;
    cue: string;
    tier: GeneTier;
    family: string;
  };
  optic_depth: {
    id: string;
    label: string;
    cue: string;
    tier: GeneTier;
    carrier_compat: string[];
  };
  substrate_medium: {
    id: string;
    label: string;
    cue: string;
    tier: GeneTier;
    carrier: Carrier;
  };
  aesthetic_catalyst: {
    id: string;
    label: string;
  };
}

export interface DirectorProposal {
  id: string;
  slot: 1 | 2 | 3;
  label: string;
  tierRole:
    | "原图高契合经典极境"
    | "跨界长尾新物种破界"
    | "私人配方直出"
    | "精确手术直修";
  carrier: Carrier;
  rawGeneIds: string[];
  genes: GeneTriad;
  compiledPrompt: string;
}

export interface PlanResponse {
  ok: true;
  mode: PlanMode;
  proposals: DirectorProposal[];
}

export type RenderDeliveryMode = "inline_sse" | "binary_result";

export interface RenderRequest {
  compiledPrompt: string;
  aspectRatio: AspectRatio;
  tier: RenderTier;
  image1Base64?: string;
  image1AssetId?: string;
  image1MimeType: "image/jpeg" | "image/png";
  image2Base64?: string;
  image2AssetId?: string;
  image2MimeType?: "image/jpeg" | "image/png";
  attempt?: number;
  delivery?: RenderDeliveryMode;
}

export interface AssetUploadResponse {
  ok: true;
  assetId: string;
  mimeType: "image/jpeg" | "image/png";
  bytes: number;
}

export interface RenderImageReadyEvent {
  ok: true;
  resultId: string;
  mimeType: string;
  bytes: number;
  elapsedMs: number;
  attempt: number;
  model: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  optimized?: boolean;
}

export interface RenderImageInlineEvent {
  ok: true;
  mimeType: string;
  base64: string;
  bytes: number;
  elapsedMs: number;
  attempt: number;
  model: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  optimized?: boolean;
}

export interface PlanPreliminarySlot {
  slot: 1 | 2 | 3;
  preliminaryLabel: string;
  tierRole: DirectorProposal["tierRole"];
  carrier: Carrier;
  rawGeneIds: string[];
  genes: GeneTriad;
}

export type PlanStreamEvent =
  | {
      event: "seeds";
      data: {
        ok: true;
        mode: PlanMode;
        elapsedMs: number;
        slots: PlanPreliminarySlot[];
      };
    }
  | {
      event: "heartbeat";
      data: {
        phase: "planning";
        elapsedMs: number;
        bytesReceived: number;
      };
    }
  | {
      event: "proposal";
      data: {
        proposal: DirectorProposal;
        elapsedMs: number;
      };
    }
  | {
      event: "done";
      data: {
        ok: true;
        mode: PlanMode;
        proposals: DirectorProposal[];
        elapsedMs: number;
      };
    }
  | {
      event: "error";
      data: {
        ok: false;
        error: string;
        upstreamStatus?: number;
        elapsedMs: number;
      };
    };

export type RenderTelemetryPhase =
  | "uploading"
  | "connecting"
  | "upstream_waiting"
  | "streaming"
  | "decoding"
  | "done";

export interface RenderProgressEvent {
  phase: RenderTelemetryPhase;
  elapsedMs: number;
  bytesReceived: number;
  uploadLoadedBytes?: number;
  uploadTotalBytes?: number;
  attempt: number;
  model?: string;
  fallbackFrom?: string;
  fallbackReason?: string;
}

export interface RecipeRecord {
  id: string;
  name: string;
  label: string;
  carrier: Carrier;
  genes: GeneTriad;
  compiledPrompt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiErrorResponse {
  ok: false;
  error: string;
  upstreamStatus?: number;
}

export interface AuthVerifyResponse {
  ok: true;
}

export interface RecipesListResponse {
  ok: true;
  recipes: RecipeRecord[];
}

export type RecipeMutationRequest =
  | {
      action: "create";
      recipe: Omit<RecipeRecord, "id" | "createdAt" | "updatedAt">;
    }
  | {
      action: "rename";
      id: string;
      name: string;
    }
  | {
      action: "delete";
      id: string;
    };

export interface RecipeMutationResponse {
  ok: true;
  recipe?: RecipeRecord;
  recipes: RecipeRecord[];
}
