import { describe, expect, it } from "vitest";
import type { GeneTriad } from "../../shared/contracts.ts";
import {
  ALL_AXES,
  QUADRANT_SCOPES,
  getScopedAxes,
  isPhysicallyCompatible,
  sampleSeeds,
  seedDistance,
  styleGenes,
} from "../../worker/director/style-dice.ts";

function buildGeneTriad(overrides?: {
  colorId?: string;
  colorFamily?: string;
  opticId?: string;
  opticCompat?: string[];
  substrateId?: string;
  carrier?: "film" | "digital" | "print";
}): GeneTriad {
  const color =
    styleGenes.axes.color_topology.find((c) => c.id === overrides?.colorId) ??
    styleGenes.axes.color_topology[0];
  const optic =
    styleGenes.axes.optic_depth.find((o) => o.id === overrides?.opticId) ??
    styleGenes.axes.optic_depth[0];
  const substrate =
    styleGenes.axes.substrate_medium.find((s) => s.id === overrides?.substrateId) ??
    styleGenes.axes.substrate_medium[0];

  return {
    tone_skeleton: styleGenes.axes.tone_skeleton[0],
    color_topology: {
      ...color,
      ...(overrides?.colorFamily ? { family: overrides.colorFamily } : {}),
    },
    light_physics: styleGenes.axes.light_physics[0],
    optic_depth: {
      ...optic,
      ...(overrides?.opticCompat ? { carrier_compat: overrides.opticCompat } : {}),
    },
    substrate_medium: {
      ...substrate,
      ...(overrides?.carrier ? { carrier: overrides.carrier } : {}),
    },
    aesthetic_catalyst: styleGenes.axes.aesthetic_catalyst[0],
  };
}

describe("style_genes.json — V5 6-axis schema integrity", () => {
  it("contains version 5.0 and exact axis counts (16, 16, 14, 12, 12, 16)", () => {
    expect(styleGenes.version).toBe("5.0");
    expect(Object.keys(styleGenes.axes)).toEqual([
      "tone_skeleton",
      "color_topology",
      "light_physics",
      "optic_depth",
      "substrate_medium",
      "aesthetic_catalyst",
    ]);

    expect(styleGenes.axes.tone_skeleton).toHaveLength(16);
    expect(styleGenes.axes.color_topology).toHaveLength(16);
    expect(styleGenes.axes.light_physics).toHaveLength(14);
    expect(styleGenes.axes.optic_depth).toHaveLength(12);
    expect(styleGenes.axes.substrate_medium).toHaveLength(12);
    expect(styleGenes.axes.aesthetic_catalyst).toHaveLength(16);
  });

  it("has unique gene IDs within each axis and valid metadata", () => {
    for (const axis of ALL_AXES) {
      const list = styleGenes.axes[axis];
      const ids = list.map((g) => g.id);
      expect(new Set(ids).size).toBe(list.length);
      for (const item of list) {
        expect(item.id.length).toBeGreaterThan(0);
        expect(item.label.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("isPhysicallyCompatible — carrier & monochrome optical rules", () => {
  it("enforces optic_depth.carrier_compat containing substrate_medium.carrier", () => {
    // film_halation_bloom only supports ["film"]
    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "true_neutral_sunwarm",
          opticId: "film_halation_bloom",
          substrateId: "cinema_35mm_kodak_stock",
        }),
      ),
    ).toBe(true);

    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "true_neutral_sunwarm",
          opticId: "film_halation_bloom",
          substrateId: "pure_fullframe_sensor", // digital
        }),
      ),
    ).toBe(false);

    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "true_neutral_sunwarm",
          opticId: "film_halation_bloom",
          substrateId: "museum_baryta_semigloss", // print
        }),
      ),
    ).toBe(false);

    // anamorphic_oval_bokeh supports ["film", "digital"], not "print"
    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          opticId: "anamorphic_oval_bokeh",
          substrateId: "platinum_cotton_matte",
        }),
      ),
    ).toBe(false);

    // vintage_swirl_center_lock supports ["film", "print"], not "digital"
    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          opticId: "vintage_swirl_center_lock",
          substrateId: "pure_fullframe_sensor",
        }),
      ),
    ).toBe(false);
  });

  it("forbids mono color_topology combined with film_halation_bloom even on film carrier", () => {
    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "pure_silver_monochrome",
          opticId: "film_halation_bloom",
          substrateId: "classic_400_silver_grain",
        }),
      ),
    ).toBe(false);

    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "selenium_split_duotone",
          opticId: "film_halation_bloom",
          substrateId: "classic_400_silver_grain",
        }),
      ),
    ).toBe(false);

    // Allowed mono + non-halation film optic
    expect(
      isPhysicallyCompatible(
        buildGeneTriad({
          colorId: "pure_silver_monochrome",
          opticId: "reportage_35mm_context",
          substrateId: "classic_400_silver_grain",
        }),
      ),
    ).toBe(true);
  });
});

describe("sampleSeeds — balanced/wild modes, orthogonal scopes, and pool exhaustion", () => {
  it("balanced returns 3 proposals (2 classic_anchor + 1 tail_breakthrough)", () => {
    const res = sampleSeeds({ count: 3, mode: "balanced" });
    expect(res.mode).toBe("balanced");
    expect(res.count).toBe(3);
    expect(res.seeds).toHaveLength(3);

    expect(res.seeds.map((s) => s.slot)).toEqual([1, 2, 3]);
    expect(res.seeds.map((s) => s.role)).toEqual([
      "classic_anchor",
      "classic_anchor",
      "tail_breakthrough",
    ]);
    expect(res.seeds.map((s) => s.tierRole)).toEqual([
      "原图高契合经典极境",
      "原图高契合经典极境",
      "跨界长尾新物种破界",
    ]);

    for (const seed of res.seeds) {
      expect(seed.rawGeneIds).toHaveLength(6);
      expect(seed.carrier).toBe(seed.genes.substrate_medium.carrier);
      expect(isPhysicallyCompatible(seed.genes)).toBe(true);
    }
  });

  it("wild returns 3 tail_breakthrough proposals", () => {
    const res = sampleSeeds({ count: 3, mode: "wild" });
    expect(res.mode).toBe("wild");
    expect(res.seeds).toHaveLength(3);
    expect(res.seeds.map((s) => s.role)).toEqual([
      "tail_breakthrough",
      "tail_breakthrough",
      "tail_breakthrough",
    ]);
    expect(res.seeds.every((s) => s.tierRole === "跨界长尾新物种破界")).toBe(true);
    for (const seed of res.seeds) {
      expect(isPhysicallyCompatible(seed.genes)).toBe(true);
    }
  });

  it("seedDistance rewards differing IDs, families, and carriers", () => {
    const a = {
      genes: buildGeneTriad({
        colorId: "pure_silver_monochrome",
        opticId: "reportage_35mm_context",
        substrateId: "classic_400_silver_grain",
      }),
    };
    const same = { genes: buildGeneTriad({
      colorId: "pure_silver_monochrome",
      opticId: "reportage_35mm_context",
      substrateId: "classic_400_silver_grain",
    }) };
    const diff = {
      genes: buildGeneTriad({
        colorId: "coastal_slate_cool",
        opticId: "anamorphic_oval_bokeh",
        substrateId: "pure_fullframe_sensor",
      }),
    };
    expect(seedDistance(a, same)).toBe(0);
    expect(seedDistance(a, diff)).toBeGreaterThan(6);
  });

  it("applies every quadrant scope orthogonally with BOTH balanced and wild modes", () => {
    for (const scope of QUADRANT_SCOPES) {
      for (const mode of ["balanced", "wild"] as const) {
        const res = sampleSeeds({ count: 3, mode, scope });
        expect(res.seeds).toHaveLength(3);

        if (mode === "balanced") {
          expect(res.seeds.map((s) => s.role)).toEqual([
            "classic_anchor",
            "classic_anchor",
            "tail_breakthrough",
          ]);
        } else {
          expect(res.seeds.map((s) => s.role)).toEqual([
            "tail_breakthrough",
            "tail_breakthrough",
            "tail_breakthrough",
          ]);
        }

        for (const seed of res.seeds) {
          expect(isPhysicallyCompatible(seed.genes)).toBe(true);
          if (scope === "黑白银盐") {
            expect(seed.genes.color_topology.family).toBe("mono");
            expect(["film", "print"]).toContain(seed.carrier);
          } else if (scope === "彩色负片") {
            expect(seed.carrier).toBe("film");
            expect(seed.genes.color_topology.family).not.toBe("mono");
          } else if (scope === "暗调舞台") {
            expect(["dark", "hard"]).toContain(seed.genes.tone_skeleton.family);
            expect(["hard", "practical", "backlit"]).toContain(
              seed.genes.light_physics.family,
            );
          } else if (scope === "电影叙事") {
            expect(["film", "digital"]).toContain(seed.carrier);
            const scoped = getScopedAxes("电影叙事");
            expect(scoped.tone_skeleton.map((t) => t.id)).toContain(
              seed.genes.tone_skeleton.id,
            );
            expect(scoped.optic_depth.map((o) => o.id)).toContain(
              seed.genes.optic_depth.id,
            );
          } else if (scope === "清透空气") {
            expect(["bright", "soft", "balanced"]).toContain(
              seed.genes.tone_skeleton.family,
            );
            const scoped = getScopedAxes("清透空气");
            expect(scoped.light_physics.map((l) => l.id)).toContain(
              seed.genes.light_physics.id,
            );
          } else if (scope === "古典印相") {
            expect(seed.carrier).toBe("print");
          }
        }
      }
    }
  });

  it("excludedGeneIds prevents repeats when non-excluded options remain", () => {
    const exclude = [
      "long_silver_gray",
      "deep_sculpted_lowkey",
      "true_neutral_sunwarm",
      "pure_silver_monochrome",
      "north_window_falloff",
      "medium_format_creamy_separation",
      "mf_color_neg_emulsion",
      "hopper_quiet_slant",
    ];
    for (let run = 0; run < 10; run++) {
      const res = sampleSeeds({ count: 3, mode: "wild", exclude });
      for (const seed of res.seeds) {
        for (const id of seed.rawGeneIds) {
          expect(exclude).not.toContain(id);
        }
      }
    }
  });

  it("when excludedGeneIds exhausts a small quadrant pool, fallback stays strictly inside the quadrant-constrained pool", () => {
    // 1. 黑白银盐 only has 2 mono color_topology genes; excluding both must NOT leak color genes
    const allMonoIds = ["pure_silver_monochrome", "selenium_split_duotone"];
    for (const mode of ["balanced", "wild"] as const) {
      for (let i = 0; i < 12; i++) {
        const res = sampleSeeds({
          count: 3,
          mode,
          scope: "黑白银盐",
          exclude: allMonoIds,
        });
        for (const seed of res.seeds) {
          expect(seed.genes.color_topology.family).toBe("mono");
          expect(allMonoIds).toContain(seed.genes.color_topology.id);
          expect(["film", "print"]).toContain(seed.carrier);
          expect(isPhysicallyCompatible(seed.genes)).toBe(true);
        }
      }
    }

    // 2. 古典印相 only has 5 print substrates (and only 1 classic: museum_baryta_semigloss);
    // excluding all 5 print substrates must NOT leak film/digital carriers
    const allPrintIds = styleGenes.axes.substrate_medium
      .filter((s) => s.carrier === "print")
      .map((s) => s.id);
    expect(allPrintIds).toHaveLength(5);

    for (const mode of ["balanced", "wild"] as const) {
      for (let i = 0; i < 12; i++) {
        const res = sampleSeeds({
          count: 3,
          mode,
          scope: "古典印相",
          exclude: allPrintIds,
        });
        for (const seed of res.seeds) {
          expect(seed.carrier).toBe("print");
          expect(seed.genes.substrate_medium.carrier).toBe("print");
          expect(isPhysicallyCompatible(seed.genes)).toBe(true);
        }
      }
    }

    // 3. 彩色负片 excluding all film substrates must still stay on film & non-mono
    const allFilmIds = styleGenes.axes.substrate_medium
      .filter((s) => s.carrier === "film")
      .map((s) => s.id);
    for (const mode of ["balanced", "wild"] as const) {
      for (let i = 0; i < 8; i++) {
        const res = sampleSeeds({
          count: 3,
          mode,
          scope: "彩色负片",
          exclude: allFilmIds,
        });
        for (const seed of res.seeds) {
          expect(seed.carrier).toBe("film");
          expect(seed.genes.color_topology.family).not.toBe("mono");
          expect(isPhysicallyCompatible(seed.genes)).toBe(true);
        }
      }
    }
  });
});
