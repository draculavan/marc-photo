import type { Carrier, GeneTriad } from "../../shared/contracts.ts";
import rawGenesJson from "./style_genes.json";

export const CORE_AXES = [
  "tone_skeleton",
  "color_topology",
  "light_physics",
  "optic_depth",
  "substrate_medium",
] as const;

export const ALL_AXES = [...CORE_AXES, "aesthetic_catalyst"] as const;

export type CoreAxis = (typeof CORE_AXES)[number];
export type GeneAxis = (typeof ALL_AXES)[number];

export type QuadrantScope =
  | "黑白银盐"
  | "彩色负片"
  | "暗调舞台"
  | "电影叙事"
  | "清透空气"
  | "古典印相";

export const QUADRANT_SCOPES: readonly QuadrantScope[] = [
  "黑白银盐",
  "彩色负片",
  "暗调舞台",
  "电影叙事",
  "清透空气",
  "古典印相",
];

export interface StyleAxes {
  tone_skeleton: Array<GeneTriad["tone_skeleton"]>;
  color_topology: Array<GeneTriad["color_topology"]>;
  light_physics: Array<GeneTriad["light_physics"]>;
  optic_depth: Array<GeneTriad["optic_depth"]>;
  substrate_medium: Array<GeneTriad["substrate_medium"]>;
  aesthetic_catalyst: Array<GeneTriad["aesthetic_catalyst"]>;
}

export interface StyleGenesFile {
  version: string;
  axes: StyleAxes;
}

export const styleGenes = rawGenesJson as StyleGenesFile;

export type SeedRole = "classic_anchor" | "tail_breakthrough";

export interface SampleSeedsOptions {
  count?: number;
  mode?: "balanced" | "wild" | "classic";
  scope?: string;
  exclude?: string[];
}

export interface SampledSeed {
  slot: number;
  role: SeedRole;
  tierRole: "原图高契合经典极境" | "跨界长尾新物种破界";
  carrier: Carrier;
  rawGeneIds: string[];
  genes: GeneTriad;
}

export interface SampleSeedsResult {
  mode: "balanced" | "wild" | "classic";
  scope?: string;
  count: number;
  seeds: SampledSeed[];
}

const UINT32_RANGE = 0x1_0000_0000;

/** CSPRNG uniform [0, 1) using Web Crypto API. */
export function csprngRandom(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / UINT32_RANGE;
}

/** CSPRNG uniform array element pick without modulo bias. */
export function csprngChoice<T>(items: readonly T[]): T {
  if (items.length === 0) {
    throw new Error("csprngChoice called with empty array");
  }
  if (items.length === 1) {
    return items[0];
  }
  const limit = UINT32_RANGE - (UINT32_RANGE % items.length);
  const buf = new Uint32Array(1);
  let value: number;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return items[value % items.length];
}

export function isPhysicallyCompatible(genes: GeneTriad): boolean {
  const compat = genes.optic_depth.carrier_compat ?? ["film", "digital", "print"];
  if (!compat.includes(genes.substrate_medium.carrier)) {
    return false;
  }
  if (
    genes.color_topology.family === "mono" &&
    genes.optic_depth.id === "film_halation_bloom"
  ) {
    return false;
  }
  return true;
}

export function seedDistance(
  a: { genes: GeneTriad },
  b: { genes: GeneTriad },
): number {
  let score = 0;
  for (const axis of ALL_AXES) {
    const itemA = a.genes[axis] as { id: string; family?: string };
    const itemB = b.genes[axis] as { id: string; family?: string };
    if (itemA.id !== itemB.id) {
      score += 2;
    }
    if (itemA.family && itemA.family !== itemB.family) {
      score += 1;
    }
  }
  if (a.genes.substrate_medium.carrier !== b.genes.substrate_medium.carrier) {
    score += 1;
  }
  return score;
}

const CINEMA_TONE_IDS = new Set([
  "wide_cinema_latitude",
  "deep_sculpted_lowkey",
  "matte_lifted_film",
  "crisp_press_contrast",
  "dusk_underexposed_ember",
  "chiaroscuro_spotlight",
  "darkroom_edge_burn",
  "mist_isoluminant_soft",
]);

const CINEMA_OPTIC_IDS = new Set([
  "anamorphic_oval_bokeh",
  "black_promist_highlight_glow",
  "film_halation_bloom",
  "medium_format_creamy_separation",
  "reportage_35mm_context",
  "telephoto_backdrop_compression",
  "slow_shutter_kinetic_trace",
  "aerial_perspective_layered_mist",
]);

const AIRY_LIGHT_IDS = new Set([
  "north_window_falloff",
  "overcast_dome_diffusion",
  "rim_backlight_ambient_bounce",
  "blue_hour_dual_temp",
  "glass_caustic_refraction",
]);

export function normalizeScope(scope?: string): QuadrantScope | undefined {
  if (!scope) return undefined;
  const trimmed = scope.trim();
  if (!trimmed) return undefined;
  if ((QUADRANT_SCOPES as readonly string[]).includes(trimmed)) {
    return trimmed as QuadrantScope;
  }
  if (trimmed.includes("黑白") || trimmed.includes("银盐")) return "黑白银盐";
  if (trimmed.includes("彩色") || trimmed.includes("负片") || trimmed.includes("胶片")) {
    return "彩色负片";
  }
  if (trimmed.includes("暗调") || trimmed.includes("舞台")) return "暗调舞台";
  if (trimmed.includes("电影")) return "电影叙事";
  if (trimmed.includes("清透") || trimmed.includes("空气")) return "清透空气";
  if (trimmed.includes("古典") || trimmed.includes("印相") || trimmed.includes("铂金")) {
    return "古典印相";
  }
  return undefined;
}

export function getScopedAxes(scope?: string): StyleAxes {
  const base = styleGenes.axes;
  const normalized = normalizeScope(scope);

  const scoped: StyleAxes = {
    tone_skeleton: [...base.tone_skeleton],
    color_topology: [...base.color_topology],
    light_physics: [...base.light_physics],
    optic_depth: [...base.optic_depth],
    substrate_medium: [...base.substrate_medium],
    aesthetic_catalyst: [...base.aesthetic_catalyst],
  };

  if (!normalized) {
    return scoped;
  }

  switch (normalized) {
    case "黑白银盐": {
      scoped.color_topology = base.color_topology.filter((g) => g.family === "mono");
      scoped.substrate_medium = base.substrate_medium.filter(
        (g) => g.carrier === "film" || g.carrier === "print",
      );
      break;
    }
    case "彩色负片": {
      scoped.substrate_medium = base.substrate_medium.filter((g) => g.carrier === "film");
      scoped.color_topology = base.color_topology.filter((g) => g.family !== "mono");
      break;
    }
    case "暗调舞台": {
      scoped.tone_skeleton = base.tone_skeleton.filter(
        (g) => g.family === "dark" || g.family === "hard",
      );
      scoped.light_physics = base.light_physics.filter(
        (g) =>
          g.family === "hard" || g.family === "practical" || g.family === "backlit",
      );
      break;
    }
    case "电影叙事": {
      scoped.substrate_medium = base.substrate_medium.filter(
        (g) => g.carrier === "film" || g.carrier === "digital",
      );
      scoped.tone_skeleton = base.tone_skeleton.filter((g) => CINEMA_TONE_IDS.has(g.id));
      scoped.optic_depth = base.optic_depth.filter((g) => CINEMA_OPTIC_IDS.has(g.id));
      break;
    }
    case "清透空气": {
      scoped.tone_skeleton = base.tone_skeleton.filter(
        (g) =>
          g.family === "bright" || g.family === "soft" || g.family === "balanced",
      );
      scoped.light_physics = base.light_physics.filter((g) => AIRY_LIGHT_IDS.has(g.id));
      break;
    }
    case "古典印相": {
      scoped.substrate_medium = base.substrate_medium.filter(
        (g) => g.carrier === "print",
      );
      break;
    }
  }

  return scoped;
}

function isExcluded(item: { id: string; label: string }, excludedTokens: Set<string>): boolean {
  if (excludedTokens.size === 0) return false;
  const idLower = item.id.toLowerCase();
  const labelLower = item.label.toLowerCase();
  for (const tok of excludedTokens) {
    if (idLower.includes(tok) || labelLower.includes(tok)) {
      return true;
    }
  }
  return false;
}

function pickFromScopedAxis<T extends { id: string; label: string; tier?: "classic" | "tail" }>(
  scopedPool: readonly T[],
  excludedTokens: Set<string>,
  role?: SeedRole,
): T {
  // Filter out excluded genes, but NEVER escape scopedPool if exhausted
  const nonExcluded = scopedPool.filter((g) => !isExcluded(g, excludedTokens));
  const pool = nonExcluded.length > 0 ? nonExcluded : scopedPool;

  if (role === "classic_anchor") {
    const tiered = pool.filter((g) => g.tier === "classic");
    const chosenPool = tiered.length > 0 && csprngRandom() < 0.82 ? tiered : pool;
    return csprngChoice(chosenPool);
  }
  if (role === "tail_breakthrough") {
    const tiered = pool.filter((g) => g.tier === "tail");
    const chosenPool = tiered.length > 0 && csprngRandom() < 0.75 ? tiered : pool;
    return csprngChoice(chosenPool);
  }
  return csprngChoice(pool);
}

function isOpticCompatibleWith(
  optic: GeneTriad["optic_depth"],
  carrier: Carrier,
  colorFamily: string,
): boolean {
  const compat = optic.carrier_compat ?? ["film", "digital", "print"];
  if (!compat.includes(carrier)) {
    return false;
  }
  if (colorFamily === "mono" && optic.id === "film_halation_bloom") {
    return false;
  }
  return true;
}

function sampleOneCandidate(
  scopedAxes: StyleAxes,
  role: SeedRole,
  excludedTokens: Set<string>,
): { role: SeedRole; genes: GeneTriad } {
  for (let attempt = 0; attempt < 8; attempt++) {
    const substrate = pickFromScopedAxis(scopedAxes.substrate_medium, excludedTokens, role);
    const color = pickFromScopedAxis(scopedAxes.color_topology, excludedTokens, role);
    const compatibleOptics = scopedAxes.optic_depth.filter((o) =>
      isOpticCompatibleWith(o, substrate.carrier, color.family),
    );
    if (compatibleOptics.length === 0) {
      continue;
    }

    const genes: GeneTriad = {
      tone_skeleton: pickFromScopedAxis(scopedAxes.tone_skeleton, excludedTokens, role),
      color_topology: color,
      light_physics: pickFromScopedAxis(scopedAxes.light_physics, excludedTokens, role),
      optic_depth: pickFromScopedAxis(compatibleOptics, excludedTokens, role),
      substrate_medium: substrate,
      aesthetic_catalyst: pickFromScopedAxis(scopedAxes.aesthetic_catalyst, excludedTokens),
    };

    if (isPhysicallyCompatible(genes)) {
      return { role, genes };
    }
  }

  // Deterministic compatible fallback inside scopedAxes (never unconstrained axes)
  for (const fallbackSubstrate of scopedAxes.substrate_medium) {
    for (const fallbackColor of scopedAxes.color_topology) {
      const compatibleOptic = scopedAxes.optic_depth.find((o) =>
        isOpticCompatibleWith(o, fallbackSubstrate.carrier, fallbackColor.family),
      );
      if (compatibleOptic) {
        return {
          role,
          genes: {
            tone_skeleton: scopedAxes.tone_skeleton[0],
            color_topology: fallbackColor,
            light_physics: scopedAxes.light_physics[0],
            optic_depth: compatibleOptic,
            substrate_medium: fallbackSubstrate,
            aesthetic_catalyst: scopedAxes.aesthetic_catalyst[0],
          },
        };
      }
    }
  }

  return {
    role,
    genes: {
      tone_skeleton: scopedAxes.tone_skeleton[0],
      color_topology: scopedAxes.color_topology[0],
      light_physics: scopedAxes.light_physics[0],
      optic_depth: scopedAxes.optic_depth[0],
      substrate_medium: scopedAxes.substrate_medium[0],
      aesthetic_catalyst: scopedAxes.aesthetic_catalyst[0],
    },
  };
}

export function sampleSeeds(options: SampleSeedsOptions = {}): SampleSeedsResult {
  const count = Math.max(1, Math.min(12, options.count ?? 3));
  const mode = options.mode ?? "balanced";
  const scopedAxes = getScopedAxes(options.scope);
  const excludedTokens = new Set(
    (options.exclude ?? [])
      .map((tok) => tok.trim().toLowerCase())
      .filter(Boolean),
  );

  let roles: SeedRole[];
  if (mode === "wild") {
    roles = Array.from({ length: count }, () => "tail_breakthrough");
  } else if (mode === "classic") {
    roles = Array.from({ length: count }, () => "classic_anchor");
  } else {
    // 60/40 Golden Gradient: count=3 -> 2 classic + 1 tail; count=5 -> 3 classic + 2 tail
    const classicN = count > 1 ? Math.max(1, Math.round(count * 0.6)) : 1;
    const tailN = Math.max(0, count - classicN);
    roles = [
      ...Array.from({ length: classicN }, () => "classic_anchor" as const),
      ...Array.from({ length: tailN }, () => "tail_breakthrough" as const),
    ];
  }

  const chosenRaw: Array<{ role: SeedRole; genes: GeneTriad }> = [];
  const usedIds = new Set<string>();
  const seeds: SampledSeed[] = [];

  for (let i = 0; i < roles.length; i++) {
    const role = roles[i];
    let bestCandidate: { role: SeedRole; genes: GeneTriad } | null = null;
    let bestScore = -Infinity;

    for (let trial = 0; trial < 36; trial++) {
      const cand = sampleOneCandidate(scopedAxes, role, excludedTokens);
      let overlapPenalty = 0;
      for (const axis of ALL_AXES) {
        if (usedIds.has(cand.genes[axis].id)) {
          overlapPenalty += 3;
        }
      }
      const minPrevDist =
        chosenRaw.length === 0
          ? 18
          : Math.min(...chosenRaw.map((prev) => seedDistance(cand, prev)));
      const score = minPrevDist - overlapPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestCandidate = cand;
      }
    }

    const picked = bestCandidate!;
    chosenRaw.push(picked);
    for (const axis of ALL_AXES) {
      usedIds.add(picked.genes[axis].id);
    }

    const g = picked.genes;
    seeds.push({
      slot: i + 1,
      role,
      tierRole:
        role === "classic_anchor"
          ? "原图高契合经典极境"
          : "跨界长尾新物种破界",
      carrier: g.substrate_medium.carrier,
      rawGeneIds: ALL_AXES.map((axis) => g[axis].id),
      genes: g,
    });
  }

  return {
    mode,
    scope: options.scope,
    count: seeds.length,
    seeds,
  };
}

export const generateSeeds = sampleSeeds;
