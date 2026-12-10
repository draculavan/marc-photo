import type {
  ApiErrorResponse,
  Carrier,
  GeneTriad,
  RecipeMutationRequest,
  RecipeMutationResponse,
  RecipeRecord,
  RecipesListResponse,
} from "../shared/contracts.ts";
import { passcodeHash } from "./auth.ts";

export const MAX_RECIPES = 100;
export const MAX_RECIPE_PAYLOAD_BYTES = 16 * 1024; // 16 KB strict cap

const VALID_CARRIERS: ReadonlySet<Carrier> = new Set(["film", "digital", "print"]);
const REQUIRED_GENE_AXES: ReadonlyArray<keyof GeneTriad> = [
  "tone_skeleton",
  "color_topology",
  "light_physics",
  "optic_depth",
  "substrate_medium",
  "aesthetic_catalyst",
];

const textEncoder = new TextEncoder();

export function recipesKvKey(passcodeHashHex: string): string {
  return `recipes:${passcodeHashHex}`;
}

export function validateRecipePayloadSize(rawBody: string): boolean {
  return textEncoder.encode(rawBody).byteLength <= MAX_RECIPE_PAYLOAD_BYTES;
}

function hasDisallowedImageBlob(value: unknown): boolean {
  if (typeof value === "string") {
    if (/data:image\//i.test(value)) {
      return true;
    }
    const normalized = value
      .replace(/\s+/g, "")
      .replace(/(?:blob:|data:[^;,]*;base64,)/gi, "");
    // Reject long continuous base64-like runs that might disguise image bytes
    if (/[A-Za-z0-9+/=]{2048,}/.test(normalized)) {
      return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(hasDisallowedImageBlob);
  }
  if (value && typeof value === "object") {
    return Object.values(value).some(hasDisallowedImageBlob);
  }
  return false;
}

export function containsPhotoBytes(rawBody: string, parsed?: unknown): boolean {
  if (/data:image\//i.test(rawBody)) {
    return true;
  }
  if (parsed !== undefined) {
    return hasDisallowedImageBlob(parsed);
  }
  return hasDisallowedImageBlob(rawBody);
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

function errorResponse(error: string, status: number): Response {
  const body: ApiErrorResponse = { ok: false, error };
  return jsonResponse(body, status);
}

function isValidGeneTriad(genes: unknown): genes is GeneTriad {
  if (!genes || typeof genes !== "object" || Array.isArray(genes)) {
    return false;
  }
  const record = genes as Record<string, unknown>;
  for (const axis of REQUIRED_GENE_AXES) {
    const entry = record[axis];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return false;
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id.trim()) {
      return false;
    }
    if (typeof obj.label !== "string" || !obj.label.trim()) {
      return false;
    }
  }
  return true;
}

async function readRecipes(kv: KVNamespace, key: string): Promise<RecipeRecord[]> {
  const stored = await kv.get(key, "json");
  if (!Array.isArray(stored)) {
    return [];
  }
  return stored as RecipeRecord[];
}

export async function handleRecipesRequest(
  request: Request,
  env: { RECIPES_KV: KVNamespace; DARKROOM_PASSCODE?: string },
): Promise<Response> {
  const hash = await passcodeHash(env.DARKROOM_PASSCODE || "marc-photo-default");
  const key = recipesKvKey(hash);

  if (request.method === "GET") {
    const recipes = await readRecipes(env.RECIPES_KV, key);
    const body: RecipesListResponse = { ok: true, recipes };
    return jsonResponse(body, 200);
  }

  if (request.method !== "POST") {
    return errorResponse("METHOD_NOT_ALLOWED", 405);
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declaredLen = Number(contentLengthHeader);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_RECIPE_PAYLOAD_BYTES) {
      return errorResponse("PAYLOAD_TOO_LARGE", 400);
    }
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return errorResponse("INVALID_BODY", 400);
  }

  if (!validateRecipePayloadSize(rawBody)) {
    return errorResponse("PAYLOAD_TOO_LARGE", 400);
  }

  if (containsPhotoBytes(rawBody)) {
    return errorResponse("PHOTO_BYTES_FORBIDDEN", 400);
  }

  let body: RecipeMutationRequest;
  try {
    body = JSON.parse(rawBody) as RecipeMutationRequest;
  } catch {
    return errorResponse("INVALID_JSON", 400);
  }

  if (!body || typeof body !== "object" || containsPhotoBytes(rawBody, body)) {
    return errorResponse("PHOTO_BYTES_FORBIDDEN", 400);
  }

  const existing = await readRecipes(env.RECIPES_KV, key);

  if (body.action === "create") {
    if (existing.length >= MAX_RECIPES) {
      return errorResponse("RECIPE_LIMIT_REACHED", 400);
    }
    const input = body.recipe;
    if (
      !input ||
      typeof input.name !== "string" ||
      !input.name.trim() ||
      typeof input.label !== "string" ||
      !input.label.trim() ||
      !VALID_CARRIERS.has(input.carrier) ||
      typeof input.compiledPrompt !== "string" ||
      !input.compiledPrompt.trim() ||
      !isValidGeneTriad(input.genes)
    ) {
      return errorResponse("INVALID_RECIPE_DATA", 400);
    }

    const now = new Date().toISOString();
    const created: RecipeRecord = {
      id: crypto.randomUUID(),
      name: input.name.trim().slice(0, 60),
      label: input.label.trim().slice(0, 24),
      carrier: input.carrier,
      genes: input.genes,
      compiledPrompt: input.compiledPrompt.trim(),
      createdAt: now,
      updatedAt: now,
    };

    const next = [created, ...existing];
    await env.RECIPES_KV.put(key, JSON.stringify(next));
    const res: RecipeMutationResponse = { ok: true, recipe: created, recipes: next };
    return jsonResponse(res, 200);
  }

  if (body.action === "rename") {
    if (
      typeof body.id !== "string" ||
      !body.id.trim() ||
      typeof body.name !== "string" ||
      !body.name.trim()
    ) {
      return errorResponse("INVALID_RENAME_DATA", 400);
    }
    const idx = existing.findIndex((r) => r.id === body.id);
    if (idx === -1) {
      return errorResponse("RECIPE_NOT_FOUND", 404);
    }
    const updated: RecipeRecord = {
      ...existing[idx],
      name: body.name.trim().slice(0, 60),
      updatedAt: new Date().toISOString(),
    };
    const next = [...existing];
    next[idx] = updated;
    await env.RECIPES_KV.put(key, JSON.stringify(next));
    const res: RecipeMutationResponse = { ok: true, recipe: updated, recipes: next };
    return jsonResponse(res, 200);
  }

  if (body.action === "delete") {
    if (typeof body.id !== "string" || !body.id.trim()) {
      return errorResponse("INVALID_DELETE_DATA", 400);
    }
    const next = existing.filter((r) => r.id !== body.id);
    if (next.length === existing.length) {
      return errorResponse("RECIPE_NOT_FOUND", 404);
    }
    await env.RECIPES_KV.put(key, JSON.stringify(next));
    const res: RecipeMutationResponse = { ok: true, recipes: next };
    return jsonResponse(res, 200);
  }

  return errorResponse("INVALID_ACTION", 400);
}
