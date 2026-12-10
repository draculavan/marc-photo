import { DurableObject } from "cloudflare:workers";
import type {
  ApiErrorResponse,
  AspectRatio,
  Carrier,
  PlanMode,
  PlanRequest,
  PlanResponse,
  RenderRequest,
  RenderTier,
} from "../shared/contracts.ts";
import {
  buildFlashPlanRequest,
  extractFlashJsonText,
  finalizePlanProposals,
  sanitizeCompiledPrompt,
} from "./director/prompt-compiler.ts";
import { sampleSeeds, type SampledSeed } from "./director/style-dice.ts";
import {
  createPlanSseResponse,
  createRenderSseResponse,
  readUpstreamErrorText,
  wantsSseStream,
} from "./sse-stream.ts";

export interface WorkerEnv {
  ASSETS: Fetcher;
  GEMINI_PROXY: DurableObjectNamespace;
  RECIPES_KV: KVNamespace;
  GEMINI_API_KEY: string;
  DARKROOM_PASSCODE: string;
  GEMINI_BASE_URL?: string;
}

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const FLASH_PLAN_MODEL = "gemini-3.5-flash";
const VALID_ASPECT_RATIOS: ReadonlySet<AspectRatio> = new Set([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
]);
const VALID_MODES: ReadonlySet<PlanMode> = new Set([
  "balanced",
  "wild",
  "refine",
  "surgical",
  "recipe",
]);
const VALID_TIERS: ReadonlySet<RenderTier> = new Set(["1K", "2K", "4K"]);
const VALID_CARRIERS: ReadonlySet<Carrier> = new Set(["film", "digital", "print"]);
const REQUIRED_CORE_AXES = [
  "tone_skeleton",
  "color_topology",
  "light_physics",
  "optic_depth",
  "substrate_medium",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidPlanRecipe(recipe: unknown): boolean {
  if (!isPlainRecord(recipe)) {
    return false;
  }
  if (!isNonEmptyString(recipe.compiledPrompt)) {
    return false;
  }
  if (recipe.name !== undefined && typeof recipe.name !== "string") {
    return false;
  }
  if (recipe.label !== undefined && typeof recipe.label !== "string") {
    return false;
  }
  if (recipe.carrier !== undefined && !VALID_CARRIERS.has(recipe.carrier as Carrier)) {
    return false;
  }
  if (!isPlainRecord(recipe.genes)) {
    return false;
  }
  for (const axis of REQUIRED_CORE_AXES) {
    const entry = recipe.genes[axis];
    if (!isPlainRecord(entry)) {
      return false;
    }
    if (
      !isNonEmptyString(entry.id) ||
      !isNonEmptyString(entry.label) ||
      !isNonEmptyString(entry.cue)
    ) {
      return false;
    }
  }
  const catalyst = recipe.genes.aesthetic_catalyst;
  if (!isPlainRecord(catalyst)) {
    return false;
  }
  if (!isNonEmptyString(catalyst.id) || !isNonEmptyString(catalyst.label)) {
    return false;
  }
  if (catalyst.cue !== undefined && typeof catalyst.cue !== "string") {
    return false;
  }
  return true;
}

function stripDataUrlPrefix(b64: string): string {
  return b64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "").trim();
}

function jsonResponse<T>(payload: T, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(
  error: string,
  status: number,
  upstreamStatus?: number,
): Response {
  const body: ApiErrorResponse =
    upstreamStatus !== undefined
      ? { ok: false, error, upstreamStatus }
      : { ok: false, error };
  return jsonResponse(body, status);
}

export class GeminiProxyDO extends DurableObject<WorkerEnv> {
  private getBaseUrl(): string {
    return (this.env.GEMINI_BASE_URL?.trim() || GEMINI_BASE_URL).replace(/\/+$/, "");
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method !== "POST") {
      return errorResponse("METHOD_NOT_ALLOWED", 405);
    }

    if (!this.env.GEMINI_API_KEY) {
      return errorResponse("MISSING_GEMINI_API_KEY", 500);
    }

    if (url.pathname === "/plan") {
      return this.handlePlan(request);
    }
    if (url.pathname === "/render") {
      return this.handleRender(request);
    }

    return errorResponse("NOT_FOUND", 404);
  }

  private async handlePlan(request: Request): Promise<Response> {
    let body: PlanRequest;
    try {
      body = (await request.json()) as PlanRequest;
    } catch {
      return errorResponse("INVALID_JSON", 400);
    }

    if (
      !body ||
      !VALID_MODES.has(body.mode) ||
      !VALID_ASPECT_RATIOS.has(body.aspectRatio) ||
      typeof body.image1PreviewBase64 !== "string" ||
      !body.image1PreviewBase64.trim() ||
      (body.image1MimeType !== "image/jpeg" && body.image1MimeType !== "image/png")
    ) {
      return errorResponse("INVALID_PLAN_REQUEST", 400);
    }

    if (body.mode === "refine" && !body.baseProposal) {
      return errorResponse("MISSING_BASE_PROPOSAL", 400);
    }
    if (body.mode === "surgical" && !body.surgicalInstruction?.trim()) {
      return errorResponse("MISSING_SURGICAL_INSTRUCTION", 400);
    }
    if (body.mode === "recipe") {
      if (body.recipe === undefined || body.recipe === null) {
        return errorResponse("MISSING_RECIPE", 400);
      }
      if (!isValidPlanRecipe(body.recipe)) {
        return errorResponse("INVALID_RECIPE_DATA", 400);
      }
    }

    let seeds: SampledSeed[] = [];
    if (body.mode === "balanced" || body.mode === "wild") {
      const sampled = sampleSeeds({
        count: 3,
        mode: body.mode,
        scope: body.scope,
        exclude: body.excludedGeneIds,
      });
      seeds = sampled.seeds;
    }

    const flashPayload = buildFlashPlanRequest(body, seeds);
    const baseUrl = this.getBaseUrl();

    if (wantsSseStream(request)) {
      return createPlanSseResponse({
        body,
        seeds,
        flashPayload,
        baseUrl,
        apiKey: this.env.GEMINI_API_KEY,
        signal: request.signal,
      });
    }

    const upstreamUrl = `${baseUrl}/${FLASH_PLAN_MODEL}:generateContent`;

    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.env.GEMINI_API_KEY,
        },
        body: JSON.stringify(flashPayload),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upstream fetch failed";
      return errorResponse(msg, 502);
    }

    if (!upstream.ok) {
      const errMsg = await readUpstreamErrorText(upstream);
      return errorResponse(
        errMsg,
        upstream.status === 401 ? 502 : upstream.status,
        upstream.status,
      );
    }

    let flashJson: unknown;
    try {
      flashJson = await upstream.json();
    } catch {
      return errorResponse("INVALID_UPSTREAM_JSON", 502);
    }
    const textPart = extractFlashJsonText(flashJson);
    const proposals = finalizePlanProposals(body, textPart, seeds);

    const response: PlanResponse = {
      ok: true,
      mode: body.mode,
      proposals,
    };
    return jsonResponse(response, 200);
  }

  private async handleRender(request: Request): Promise<Response> {
    let body: RenderRequest;
    try {
      body = (await request.json()) as RenderRequest;
    } catch {
      return errorResponse("INVALID_JSON", 400);
    }

    if (
      !body ||
      typeof body.compiledPrompt !== "string" ||
      !body.compiledPrompt.trim() ||
      !VALID_ASPECT_RATIOS.has(body.aspectRatio) ||
      !VALID_TIERS.has(body.tier) ||
      typeof body.image1Base64 !== "string" ||
      !body.image1Base64.trim() ||
      (body.image1MimeType !== "image/jpeg" && body.image1MimeType !== "image/png")
    ) {
      return errorResponse("INVALID_RENDER_REQUEST", 400);
    }

    const model =
      body.tier === "1K" ? "gemini-3.1-flash-image" : "gemini-3-pro-image";
    const promptText = sanitizeCompiledPrompt(body.compiledPrompt);

    const parts: Array<Record<string, unknown>> = [
      { text: promptText },
      {
        inlineData: {
          mimeType: body.image1MimeType,
          data: stripDataUrlPrefix(body.image1Base64),
        },
      },
    ];

    if (body.image2Base64) {
      parts.push({
        inlineData: {
          mimeType: body.image2MimeType ?? "image/jpeg",
          data: stripDataUrlPrefix(body.image2Base64),
        },
      });
    }

    const geminiBody = {
      contents: [
        {
          role: "user",
          parts,
        },
      ],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: {
          aspectRatio: body.aspectRatio,
          imageSize: body.tier,
        },
      },
    };

    const attempt =
      typeof body.attempt === "number" &&
      Number.isFinite(body.attempt) &&
      body.attempt >= 1
        ? Math.round(body.attempt)
        : 1;

    const baseUrl = this.getBaseUrl();

    if (wantsSseStream(request)) {
      return createRenderSseResponse({
        model,
        tier: body.tier,
        aspectRatio: body.aspectRatio,
        geminiBody,
        attempt,
        baseUrl,
        apiKey: this.env.GEMINI_API_KEY,
        signal: request.signal,
      });
    }

    const upstreamUrl = `${baseUrl}/${model}:generateContent`;

    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.env.GEMINI_API_KEY,
        },
        body: JSON.stringify(geminiBody),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upstream fetch failed";
      return errorResponse(msg, 502);
    }

    if (!upstream.ok) {
      const errMsg = await readUpstreamErrorText(upstream);
      return errorResponse(
        errMsg,
        upstream.status === 401 ? 502 : upstream.status,
        upstream.status,
      );
    }

    // Zero-copy ReadableStream passthrough — NEVER buffer/parse 15-25 MB 4K payloads in Worker/DO
    const headers = new Headers();
    headers.set(
      "Content-Type",
      upstream.headers.get("Content-Type") || "application/json; charset=utf-8",
    );
    headers.set("Cache-Control", "no-store");
    headers.set("X-Render-Model", model);
    headers.set("X-Render-Tier", body.tier);
    headers.set("X-Render-Aspect", body.aspectRatio);

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  }
}
