import { describe, expect, it } from "vitest";
import type { GeneTriad, RecipeRecord } from "../../shared/contracts.ts";
import {
  PASSCODE_HEADER,
  passcodeHash,
  requireDarkroomAuth,
  verifyPasscodeConstantTime,
} from "../../worker/auth.ts";
import {
  MAX_RECIPES,
  MAX_RECIPE_PAYLOAD_BYTES,
  handleRecipesRequest,
  recipesKvKey,
} from "../../worker/recipes.ts";

function makeSampleGenes(): GeneTriad {
  return {
    tone_skeleton: {
      id: "deep_sculpted_lowkey",
      label: "沉稳低照度深黑位",
      cue: "果断压低次要环境亮度，仅留主光雕塑立体感",
      tier: "classic",
      family: "dark",
    },
    color_topology: {
      id: "golden_key_cool_shadow",
      label: "暖金受光与冷灰背影",
      cue: "受光面饱满温暖，背光阴影退入干净克制的中性偏冷灰",
      tier: "classic",
      family: "split",
    },
    light_physics: {
      id: "narrow_stage_shaft",
      label: "窄角追光硬切压暗背景",
      cue: "高反差主光精准锚定核心人物动作",
      tier: "tail",
      family: "hard",
    },
    optic_depth: {
      id: "vintage_prime_microcontrast",
      label: "经典老定焦温润焦外过渡",
      cue: "焦内扎实不干硬",
      tier: "classic",
      carrier_compat: ["film", "digital", "print"],
    },
    substrate_medium: {
      id: "cinema_35mm_kodak_stock",
      label: "35mm 电影负片厚重乳剂",
      cue: "柔和有机的电影底片颗粒",
      tier: "classic",
      carrier: "film",
    },
    aesthetic_catalyst: {
      id: "deakins_single_motivated_source",
      label: "罗杰·迪金斯式的极简单一实景光源与干净暗部轮廓",
    },
  };
}

function createMemoryKV() {
  const store = new Map<string, string>();

  const kv = {
    async get(key: string, type?: string) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      if (type === "json") {
        return JSON.parse(raw) as unknown;
      }
      return raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return {
        keys: Array.from(store.keys()).map((name) => ({ name })),
        list_complete: true,
        cacheStatus: null,
      };
    },
    async getWithMetadata(key: string, type?: string) {
      const value = await kv.get(key, type);
      return { value, metadata: null, cacheStatus: null };
    },
  };

  return {
    kv: kv as unknown as KVNamespace,
    store,
  };
}

function makeRecipeInput(name = "舞台暖金负片") {
  return {
    name,
    label: "暗金负片",
    carrier: "film" as const,
    genes: makeSampleGenes(),
    compiledPrompt:
      "Using Image 1 as the strict photographic reference, preserve facial bone structure and stage geometry while grading into warm tungsten highlights and clean obsidian shadows. Retain authentic skin micro-texture and fine 35mm emulsion grain.",
  };
}

function makeRecipesRequest(method: "GET" | "POST" | "PUT", body?: unknown): Request {
  const init: RequestInit = {
    method,
    headers: {
      "Content-Type": "application/json",
    },
  };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return new Request("https://darkroom.local/api/recipes", init);
}

describe("auth.ts — constant-time passcode verification & hashing", () => {
  it("rejects empty, null, undefined, and mismatched passcodes", async () => {
    expect(await verifyPasscodeConstantTime("", "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime(null, "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime(undefined, "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime("sample-darkroom-key", "")).toBe(false);
    expect(await verifyPasscodeConstantTime("sample-darkroom-key", null)).toBe(false);
    expect(await verifyPasscodeConstantTime("wrong", "sample-darkroom-key")).toBe(false);
    // Same-length mismatch
    expect(await verifyPasscodeConstantTime("sample-darkroom-kXy", "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime("sample-darkroom-keY", "sample-darkroom-key")).toBe(false);
  });

  it("accepts exact passcode matches", async () => {
    expect(await verifyPasscodeConstantTime("sample-darkroom-key", "sample-darkroom-key")).toBe(true);
    expect(await verifyPasscodeConstantTime("暗房2026!", "暗房2026!")).toBe(true);
  });

  it("requireDarkroomAuth returns 401 UNAUTHORIZED on missing/wrong header and null on match", async () => {
    const env = { DARKROOM_PASSCODE: "sample-darkroom-key" };

    const missingResp = await requireDarkroomAuth(
      new Request("https://darkroom.local/api/recipes"),
      env,
    );
    expect(missingResp).not.toBeNull();
    expect(missingResp!.status).toBe(401);
    expect(await missingResp!.json()).toEqual({ ok: false, error: "UNAUTHORIZED" });

    const emptyResp = await requireDarkroomAuth(
      new Request("https://darkroom.local/api/recipes", {
        headers: { [PASSCODE_HEADER]: "" },
      }),
      env,
    );
    expect(emptyResp!.status).toBe(401);

    const wrongResp = await requireDarkroomAuth(
      new Request("https://darkroom.local/api/recipes", {
        headers: { [PASSCODE_HEADER]: "wrongpass" },
      }),
      env,
    );
    expect(wrongResp!.status).toBe(401);

    const okResp = await requireDarkroomAuth(
      new Request("https://darkroom.local/api/recipes", {
        headers: { [PASSCODE_HEADER]: "sample-darkroom-key" },
      }),
      env,
    );
    expect(okResp).toBeNull();
  });

  it("derives deterministic 64-char SHA-256 hex passcodeHash and namespaced KV key", async () => {
    const hashA = await passcodeHash("sample-darkroom-key");
    const hashB = await passcodeHash("sample-darkroom-key");
    const hashOther = await passcodeHash("another-passcode");

    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashOther);
    expect(recipesKvKey(hashA)).toBe(`recipes:${hashA}`);
  });
});

describe("recipes.ts — KV namespacing, CRUD, 100-cap, and zero-photo-bytes guard", () => {
  it("namespaces RECIPES_KV keys by recipes:<passcodeHash>", async () => {
    const { kv, store } = createMemoryKV();
    const passcode = "sample-darkroom-key";
    const expectedKey = `recipes:${await passcodeHash(passcode)}`;

    const createRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "create", recipe: makeRecipeInput() }),
      { RECIPES_KV: kv, DARKROOM_PASSCODE: passcode },
    );
    expect(createRes.status).toBe(200);
    expect(store.has(expectedKey)).toBe(true);

    // Different passcode sees an isolated empty list
    const otherListRes = await handleRecipesRequest(makeRecipesRequest("GET"), {
      RECIPES_KV: kv,
      DARKROOM_PASSCODE: "different-passcode",
    });
    expect(otherListRes.status).toBe(200);
    expect(await otherListRes.json()).toEqual({ ok: true, recipes: [] });
  });

  it("supports GET, create, rename, delete and returns 404 for missing IDs", async () => {
    const { kv } = createMemoryKV();
    const env = { RECIPES_KV: kv, DARKROOM_PASSCODE: "sample-darkroom-key" };

    // Initial GET
    const emptyRes = await handleRecipesRequest(makeRecipesRequest("GET"), env);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ ok: true, recipes: [] });

    // Create
    const createRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "create", recipe: makeRecipeInput("配方一号") }),
      env,
    );
    expect(createRes.status).toBe(200);
    const createdJson = (await createRes.json()) as {
      ok: true;
      recipe: RecipeRecord;
      recipes: RecipeRecord[];
    };
    expect(createdJson.ok).toBe(true);
    expect(createdJson.recipe.name).toBe("配方一号");
    expect(createdJson.recipe.id).toBeTruthy();
    expect(createdJson.recipes).toHaveLength(1);

    const recipeId = createdJson.recipe.id;

    // Rename
    const renameRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "rename", id: recipeId, name: "夜场暖金重命名" }),
      env,
    );
    expect(renameRes.status).toBe(200);
    const renamedJson = (await renameRes.json()) as {
      ok: true;
      recipe: RecipeRecord;
      recipes: RecipeRecord[];
    };
    expect(renamedJson.recipe.name).toBe("夜场暖金重命名");
    expect(renamedJson.recipes[0].name).toBe("夜场暖金重命名");

    // Rename missing -> 404
    const missingRename = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "rename", id: "non-existent", name: "x" }),
      env,
    );
    expect(missingRename.status).toBe(404);
    expect(await missingRename.json()).toEqual({ ok: false, error: "RECIPE_NOT_FOUND" });

    // Delete missing -> 404
    const missingDelete = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "delete", id: "non-existent" }),
      env,
    );
    expect(missingDelete.status).toBe(404);
    expect(await missingDelete.json()).toEqual({ ok: false, error: "RECIPE_NOT_FOUND" });

    // Delete existing
    const deleteRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "delete", id: recipeId }),
      env,
    );
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ ok: true, recipes: [] });

    // GET confirms deleted
    const afterDeleteRes = await handleRecipesRequest(makeRecipesRequest("GET"), env);
    expect(await afterDeleteRes.json()).toEqual({ ok: true, recipes: [] });

    // Unsupported HTTP method -> 405
    const putRes = await handleRecipesRequest(makeRecipesRequest("PUT"), env);
    expect(putRes.status).toBe(405);
  });

  it("enforces the 100-recipe cap with 400 RECIPE_LIMIT_REACHED", async () => {
    const { kv } = createMemoryKV();
    const passcode = "sample-darkroom-key";
    const env = { RECIPES_KV: kv, DARKROOM_PASSCODE: passcode };
    const key = recipesKvKey(await passcodeHash(passcode));

    const seeded: RecipeRecord[] = Array.from({ length: MAX_RECIPES }, (_, i) => ({
      id: `recipe-${i}`,
      name: `配方-${i}`,
      label: "配方",
      carrier: "film",
      genes: makeSampleGenes(),
      compiledPrompt: "Using Image 1, apply subtle film tone.",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    }));
    await kv.put(key, JSON.stringify(seeded));

    const overCapRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "create", recipe: makeRecipeInput("第101个") }),
      env,
    );
    expect(overCapRes.status).toBe(400);
    expect(await overCapRes.json()).toEqual({
      ok: false,
      error: "RECIPE_LIMIT_REACHED",
    });

    // Deleting one frees space for a new create
    const delRes = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "delete", id: "recipe-0" }),
      env,
    );
    expect(delRes.status).toBe(200);

    const createAfterDel = await handleRecipesRequest(
      makeRecipesRequest("POST", { action: "create", recipe: makeRecipeInput("第100个替补") }),
      env,
    );
    expect(createAfterDel.status).toBe(200);
  });

  it("rejects payloads containing data:image/ URLs, large base64 blobs, or > 16 KB bodies", async () => {
    const { kv } = createMemoryKV();
    const env = { RECIPES_KV: kv, DARKROOM_PASSCODE: "sample-darkroom-key" };

    // 1. data:image/ in compiledPrompt
    const dataUrlPayload = {
      action: "create",
      recipe: {
        ...makeRecipeInput("含图配方"),
        compiledPrompt: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==",
      },
    };
    const dataUrlRes = await handleRecipesRequest(
      makeRecipesRequest("POST", dataUrlPayload),
      env,
    );
    expect(dataUrlRes.status).toBe(400);
    expect(await dataUrlRes.json()).toMatchObject({ ok: false });

    // 2. data:image/ in name
    const dataUrlInNameRes = await handleRecipesRequest(
      makeRecipesRequest("POST", {
        action: "create",
        recipe: makeRecipeInput("data:image/png;base64,iVBORw0KGgo="),
      }),
      env,
    );
    expect(dataUrlInNameRes.status).toBe(400);

    // 3. Large raw base64 string (> 4096 chars, even under 16 KB total)
    const sneakyBlob = "A".repeat(5000);
    const sneakyRes = await handleRecipesRequest(
      makeRecipesRequest("POST", {
        action: "create",
        recipe: {
          ...makeRecipeInput("偷渡Base64"),
          compiledPrompt: sneakyBlob,
        },
      }),
      env,
    );
    expect(sneakyRes.status).toBe(400);

    // 4. Payload > 16 KB
    const oversizedText = "word ".repeat(Math.ceil(MAX_RECIPE_PAYLOAD_BYTES / 4));
    const oversizedRes = await handleRecipesRequest(
      makeRecipesRequest("POST", {
        action: "create",
        recipe: {
          ...makeRecipeInput("超大文本"),
          compiledPrompt: oversizedText,
        },
      }),
      env,
    );
    expect(oversizedRes.status).toBe(400);
    expect(await oversizedRes.json()).toEqual({
      ok: false,
      error: "PAYLOAD_TOO_LARGE",
    });
  });
});
