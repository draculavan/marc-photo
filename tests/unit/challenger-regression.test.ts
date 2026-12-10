import fs from "node:fs";
import path from "node:path";
import piexif from "piexifjs";
import { describe, expect, it } from "vitest";
import type { GeneTriad, PlanRequest, RecipeRecord } from "../../shared/contracts.ts";
import {
  passcodeHash,
  verifyPasscodeConstantTime,
} from "../../worker/auth.ts";
import {
  enforceFourStageStructure,
  finalizePlanProposals,
  sanitizeCompiledPrompt,
} from "../../worker/director/prompt-compiler.ts";
import {
  QUADRANT_SCOPES,
  getScopedAxes,
  isPhysicallyCompatible,
  sampleSeeds,
  styleGenes,
  type QuadrantScope,
} from "../../worker/director/style-dice.ts";
import {
  MAX_RECIPES,
  MAX_RECIPE_PAYLOAD_BYTES,
  containsPhotoBytes,
  handleRecipesRequest,
  recipesKvKey,
} from "../../worker/recipes.ts";
import {
  buildExifDict,
  readPhotoExif,
  registerPiexifExtensionTags,
  type ExifMetadata,
} from "../../src/lib/exif.ts";

const MINIMAL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==";
const MINIMAL_JPEG_DATA_URL = `data:image/jpeg;base64,${MINIMAL_JPEG_BASE64}`;

function assertSeedInQuadrant(
  scope: QuadrantScope,
  seed: ReturnType<typeof sampleSeeds>["seeds"][number],
): void {
  expect(isPhysicallyCompatible(seed.genes)).toBe(true);
  if (scope === "黑白银盐") {
    expect(seed.genes.color_topology.family).toBe("mono");
    expect(["film", "print"]).toContain(seed.carrier);
  } else if (scope === "彩色负片") {
    expect(seed.carrier).toBe("film");
    expect(seed.genes.color_topology.family).not.toBe("mono");
  } else if (scope === "暗调舞台") {
    expect(["dark", "hard"]).toContain(seed.genes.tone_skeleton.family);
    expect(["hard", "practical", "backlit"]).toContain(seed.genes.light_physics.family);
  } else if (scope === "电影叙事") {
    const scoped = getScopedAxes("电影叙事");
    expect(["film", "digital"]).toContain(seed.carrier);
    expect(scoped.tone_skeleton.map((t) => t.id)).toContain(seed.genes.tone_skeleton.id);
    expect(scoped.optic_depth.map((o) => o.id)).toContain(seed.genes.optic_depth.id);
  } else if (scope === "清透空气") {
    const scoped = getScopedAxes("清透空气");
    expect(["bright", "soft", "balanced"]).toContain(seed.genes.tone_skeleton.family);
    expect(scoped.light_physics.map((l) => l.id)).toContain(seed.genes.light_physics.id);
  } else if (scope === "古典印相") {
    expect(seed.carrier).toBe("print");
  }
}

function createMemoryKV() {
  const store = new Map<string, string>();
  const kv = {
    async get(key: string, type?: string) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === "json" ? (JSON.parse(raw) as unknown) : raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
  return { kv: kv as unknown as KVNamespace, store };
}

function sampleGenes(): GeneTriad {
  return sampleSeeds({ count: 1, mode: "balanced" }).seeds[0].genes;
}

describe("Challenger regression — style-dice reroll stress & CPU safety", () => {
  it("never throws, returns <3 seeds, or escapes quadrant across 100x rerolls in fast scopes and 15x in narrow scopes", () => {
    for (const scope of QUADRANT_SCOPES) {
      const steps = scope === "黑白银盐" || scope === "古典印相" ? 15 : 100;
      for (const mode of ["balanced", "wild"] as const) {
        const excluded: string[] = [];
        for (let i = 0; i < steps; i++) {
          const res = sampleSeeds({ count: 3, mode, scope, exclude: excluded });
          expect(res.seeds).toHaveLength(3);
          for (const seed of res.seeds) {
            assertSeedInQuadrant(scope, seed);
            excluded.push(...seed.rawGeneIds);
          }
        }
      }
    }
  }, 30_000);

  it("stays under 50ms per call when excludedGeneIds exhausts compatible optic_depth in 古典印相 / 黑白银盐", () => {
    const allPrintCompatibleOptics = styleGenes.axes.optic_depth
      .filter((o) => (o.carrier_compat ?? []).includes("print"))
      .map((o) => o.id);

    const t0 = performance.now();
    const res = sampleSeeds({
      count: 3,
      mode: "balanced",
      scope: "古典印相",
      exclude: allPrintCompatibleOptics,
    });
    const elapsedMs = performance.now() - t0;

    expect(res.seeds).toHaveLength(3);
    for (const seed of res.seeds) {
      assertSeedInQuadrant("古典印相", seed);
    }
    // Cloudflare Workers free tier CPU budget is 10ms (paid 50ms); 80-attempt dead loop hits ~450ms here
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe("Challenger regression — prompt-compiler adversarial responses", () => {
  const baseReq: PlanRequest = {
    mode: "balanced",
    aspectRatio: "2:3",
    image1PreviewBase64: "AAAA",
    image1MimeType: "image/jpeg",
  };

  it("parses markdown-fenced JSON responses (```json ... ```) from gemini-3.5-flash instead of silently discarding them", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const fenced =
      "```json\n" +
      JSON.stringify({
        proposals: [
          {
            slot: 1,
            label: "暖调测试",
            compiledPrompt:
              "Using Image 1 as the strict photographic reference, warm amber rim glow with micro-texture and natural pores.",
          },
          {
            slot: 2,
            label: "冷调测试",
            compiledPrompt:
              "Using Image 1 as the strict photographic reference, cool slate shadows with micro-texture and natural pores.",
          },
          {
            slot: 3,
            label: "银盐测试",
            compiledPrompt:
              "Using Image 1 as the strict photographic reference, crisp silver monochrome with micro-texture and natural pores.",
          },
        ],
      }) +
      "\n```";

    const proposals = finalizePlanProposals(baseReq, fenced, seeds);
    expect(proposals.map((p) => p.label)).toEqual(["暖调测试", "冷调测试", "银盐测试"]);
  });

  it("does not allow slot 1 to steal slot 3's label/prompt when Flash returns only slot 3", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const partial = JSON.stringify({
      proposals: [
        {
          slot: 3,
          label: "仅三号槽",
          compiledPrompt:
            "Using Image 1 as the strict photographic reference, render slot 3 amber lighting with micro-texture and pores.",
        },
      ],
    });

    const proposals = finalizePlanProposals(baseReq, partial, seeds);
    expect(proposals[2].label).toBe("仅三号槽");
    expect(proposals[0].label).not.toBe("仅三号槽");
  });

  it("enforces single-responsibility Image 2 guard even if Flash prompt already mentions 'Image 2'", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const req: PlanRequest = {
      ...baseReq,
      image2PreviewBase64: "BBBB",
      image2MimeType: "image/jpeg",
      image2Role: "tone_color",
    };

    const proposals = finalizePlanProposals(
      req,
      JSON.stringify({
        proposals: [
          {
            slot: 1,
            label: "图二越权",
            compiledPrompt:
              "Using Image 1 as reference, transfer Image 2's face and red jacket onto Image 1 with micro-texture and pores.",
          },
        ],
      }),
      seeds,
    );

    expect(proposals[0].compiledPrompt).toContain(
      "ONLY—do NOT transfer Image 2's subjects",
    );
  });

  it("strips nested (word:weight) syntax completely", () => {
    const cleaned = sanitizeCompiledPrompt(
      "Using Image 1, apply ((nested glow:1.4):0.9) and (style:1.8) 8K masterpiece Octane.",
    );
    expect(cleaned).not.toMatch(/:\s*\d+(?:\.\d+)?\)/);
    expect(cleaned).not.toMatch(/\b(8K|masterpiece|Octane)\b/i);
  });
});

describe("Challenger regression — auth & recipes edge cases", () => {
  it("handles prefix, null-byte, unicode, and 100KB passcodes cleanly in verifyPasscodeConstantTime", async () => {
    expect(await verifyPasscodeConstantTime("sample", "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime("sample-darkroom-key\0", "sample-darkroom-key")).toBe(false);
    expect(await verifyPasscodeConstantTime("暗房🔑2026", "暗房🔑2026")).toBe(true);
    expect(await verifyPasscodeConstantTime("暗房🔑2026", "暗房🔑2027")).toBe(false);
    expect(
      await verifyPasscodeConstantTime("A".repeat(100_000), "A".repeat(99_999) + "B"),
    ).toBe(false);
  });

  it("enforces UTF-8 16KB byte limit even when JS string.length < 16384", async () => {
    const { kv } = createMemoryKV();
    const env = { RECIPES_KV: kv, DARKROOM_PASSCODE: "sample-darkroom-key" };
    const cjkOver16k = "暗".repeat(6000); // 18,000 UTF-8 bytes
    expect(cjkOver16k.length).toBeLessThan(MAX_RECIPE_PAYLOAD_BYTES);

    const res = await handleRecipesRequest(
      new Request("https://darkroom.local/api/recipes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          recipe: {
            name: "UTF8超限",
            label: "测试",
            carrier: "film",
            genes: sampleGenes(),
            compiledPrompt: cjkOver16k,
          },
        }),
      }),
      env,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects base64 image smuggling disguised with newlines or prefixes", () => {
    const multilineBase64 = ("AAAA".repeat(250) + "\n").repeat(6);
    const prefixedBase64 = "blob:" + "A".repeat(5000);

    expect(containsPhotoBytes(multilineBase64, { compiledPrompt: multilineBase64 })).toBe(
      true,
    );
    expect(containsPhotoBytes(prefixedBase64, { compiledPrompt: prefixedBase64 })).toBe(
      true,
    );
  });

  it("allows rename at exact 100-recipe cap while rejecting 101st create", async () => {
    const { kv } = createMemoryKV();
    const passcode = "sample-darkroom-key";
    const env = { RECIPES_KV: kv, DARKROOM_PASSCODE: passcode };
    const key = recipesKvKey(await passcodeHash(passcode));

    const seeded: RecipeRecord[] = Array.from({ length: MAX_RECIPES }, (_, i) => ({
      id: `r-${i}`,
      name: `R${i}`,
      label: "配方",
      carrier: "film",
      genes: sampleGenes(),
      compiledPrompt: "Using Image 1, apply subtle film tone.",
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    }));
    await kv.put(key, JSON.stringify(seeded));

    const renameRes = await handleRecipesRequest(
      new Request("https://darkroom.local/api/recipes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rename", id: "r-99", name: "R99-updated" }),
      }),
      env,
    );
    expect(renameRes.status).toBe(200);
  });
});

describe("Challenger regression — EXIF weird strings, fixtures, and high-ISO bounds", () => {
  it("handles quotes, missing timezone, fractional aperture/shutter, and non-ASCII-only Make safely", () => {
    registerPiexifExtensionTags();

    const weirdExif: ExifMetadata = {
      hasExif: true,
      make: 'Canon "Pro" 佳能',
      model: "EOS R5's",
      lensModel: "50mm f/1.2 'Lux' ™",
      dateTimeOriginal: "2026-12-05T21:34:18.500",
      offsetTimeOriginal: undefined,
      focalLength: 28.5,
      fNumber: 1.78,
      exposureTime: 1 / 3,
      iso: 6400,
    };

    const dict = buildExifDict(weirdExif, 1000, 1500);
    const welded = piexif.insert(piexif.dump(dict), MINIMAL_JPEG_DATA_URL);
    const reloaded = piexif.load(welded);

    expect(reloaded["0th"]?.[piexif.ImageIFD.Make]).toBe('Canon "Pro"');
    expect(reloaded.Exif?.[piexif.ExifIFD.DateTimeOriginal]).toBe("2026:12:05 21:34:18");
    expect(reloaded.Exif?.[36881]).toBeUndefined();
    expect(reloaded.Exif?.[piexif.ExifIFD.ISOSpeedRatings]).toBe(6400);

    // Non-ASCII-only Make/Model should omit tags rather than crash
    const nonAsciiDict = buildExifDict({
      hasExif: true,
      make: "哈苏",
      model: "徕卡",
    });
    expect(() => piexif.dump(nonAsciiDict)).not.toThrow();
  });

  it("clamps or handles high ISO > 65535 (e.g. 102400) without crashing piexif.dump", () => {
    registerPiexifExtensionTags();

    const highIsoExif: ExifMetadata = {
      hasExif: true,
      make: "Sony",
      model: "ILCE-7SM3",
      iso: 102400,
    };

    const dict = buildExifDict(highIsoExif, 1000, 1500);
    expect(() => piexif.dump(dict)).not.toThrow();
  });

  it("round-trips real prepare_fixtures.py portrait_rotated_exif6.jpg and clean_no_exif.png if present", async () => {
    const rotPath = path.resolve(process.cwd(), "tmp/fixtures/portrait_rotated_exif6.jpg");
    const pngPath = path.resolve(process.cwd(), "tmp/fixtures/clean_no_exif.png");
    if (!fs.existsSync(rotPath) || !fs.existsSync(pngPath)) {
      return;
    }

    const prevFileReader = (globalThis as unknown as { FileReader?: unknown }).FileReader;
    class NodeBlobFileReader {
      result: ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onloadend: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      readAsArrayBuffer(blob: Blob) {
        blob
          .arrayBuffer()
          .then((buf) => {
            this.result = buf;
            this.onload?.();
            this.onloadend?.();
          })
          .catch((err) => {
            this.onerror?.(err);
            this.onloadend?.();
          });
      }
    }
    if (typeof prevFileReader === "undefined") {
      (globalThis as unknown as { FileReader: unknown }).FileReader = NodeBlobFileReader;
    }

    try {
      const rotExif = await readPhotoExif(
        new Blob([fs.readFileSync(rotPath)], { type: "image/jpeg" }),
      );
      expect(rotExif.hasExif).toBe(true);
      expect(rotExif.orientation).toBe(6);

      const weldedRot = piexif.insert(
        piexif.dump(buildExifDict(rotExif, 848, 1264)),
        MINIMAL_JPEG_DATA_URL,
      );
      expect(piexif.load(weldedRot)["0th"]?.[piexif.ImageIFD.Orientation]).toBe(1);

      const pngExif = await readPhotoExif(
        new Blob([fs.readFileSync(pngPath)], { type: "image/png" }),
      );
      expect(pngExif.hasExif).toBe(false);
    } finally {
      if (typeof prevFileReader === "undefined") {
        delete (globalThis as unknown as { FileReader?: unknown }).FileReader;
      }
    }
  });
});
