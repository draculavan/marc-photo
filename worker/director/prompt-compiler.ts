import type {
  Carrier,
  DirectorProposal,
  GeneTriad,
  PlanPreliminarySlot,
  PlanRequest,
  ReferenceRole,
  TweakPillId,
} from "../../shared/contracts.ts";
import { ALL_AXES, styleGenes, type SampledSeed } from "./style-dice.ts";

export const BANNED_BUZZWORDS: readonly string[] = [
  "8K",
  "CG",
  "CGI",
  "Octane",
  "Octane Render",
  "Unreal Engine",
  "hyper-detailed",
  "hyperdetailed",
  "masterpiece",
  "perfect skin",
  "flawless lighting",
];

export const TWEAK_PILL_INSTRUCTIONS: Record<TweakPillId, string> = {
  deeper_shadows:
    "Deepen shadow density and anchor clean obsidian blacks without lifting dark midtones into muddy gray.",
  softer_highlights:
    "Soften specular highlight roll-off and smooth bright tonal transitions without hard digital clipping.",
  finer_grain:
    "Refine emulsion or sensor texture into finer, subtler micro-grain while keeping skin pores and fabric weave crisp.",
  lock_framing:
    "Keep camera framing locked with zero crop, tilt, or perspective shift.",
  borrow_element:
    "Integrate one physically compatible optical or tonal accent from the secondary proposal while keeping the primary proposal as the sole structural spine.",
};

export const IMAGE2_ROLE_INSTRUCTIONS: Record<ReferenceRole, string> = {
  tone_color:
    "Use Image 2 strictly for lighting mood, tonal contrast, and color architecture ONLY—do NOT transfer Image 2's subjects, facial features, pose, clothing, or background.",
  material_wardrobe:
    "Use Image 2 strictly for wardrobe cut, fabric drape, and surface material texture ONLY—do NOT alter Image 1's subject identity, pose proportions, or surrounding scene geometry.",
  composite:
    "Use Image 2 for natural dual-image subject or scene synthesis while keeping Image 1 as the primary identity, perspective, and light-direction master with grounded contact shadows.",
};

const MEDIUM_GUARD_MAP: Record<Carrier, string> = {
  film: "coherent organic film emulsion grain across a single unified optical light world",
  digital:
    "coherent full-frame optical sensor micro-texture across a single unified light world",
  print:
    "coherent physical darkroom print paper fiber and tonal depth across a single unified light world",
};

const DEFAULT_FALLBACK_GENES: GeneTriad = {
  tone_skeleton: styleGenes.axes.tone_skeleton[0],
  color_topology: styleGenes.axes.color_topology[0],
  light_physics: styleGenes.axes.light_physics[0],
  optic_depth: styleGenes.axes.optic_depth[0],
  substrate_medium: styleGenes.axes.substrate_medium[0],
  aesthetic_catalyst: styleGenes.axes.aesthetic_catalyst[0],
};

function stripLeadingStripPrefix(base64: string): string {
  return base64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "").trim();
}

/**
 * Removes legacy 3D/AI buzzwords and `(style:1.3)` weighting syntax.
 */
export function sanitizeCompiledPrompt(prompt: string): string {
  let out = prompt;

  // Replace "(phrase:1.3)" or "(phrase:0.85)" weighting syntax (including nested groups) with "phrase"
  let prev: string;
  do {
    prev = out;
    out = out.replace(/\(([^()]+?):\s*\d+(?:\.\d+)?\)/g, "$1");
  } while (out !== prev);

  // Strip banned buzzwords in descending length order so multi-word phrases go first
  const sorted = [...BANNED_BUZZWORDS].sort((a, b) => b.length - a.length);
  for (const term of sorted) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`\\b${escaped}\\b`, "gi");
    out = out.replace(regex, "");
  }

  // Clean dangling punctuation & excess whitespace left by removals
  out = out
    .replace(/\s*,\s*,+/g, ", ")
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/^[\s,.;:]+/, "")
    .trim();

  return out;
}

function defaultAnchorSentence(isSurgical: boolean): string {
  if (isSurgical) {
    return "Using Image 1 as the strict photographic reference, preserve the subject's exact facial bone structure, eye expression, pose proportions, scene geometry, and any visible text or logos unchanged.";
  }
  return "Using Image 1 as the strict photographic reference, preserve the subject's exact facial bone structure, eye expression, pose proportions, real scene geometry, and any exact visible lettering or logos unaltered; transform only light, tonal palette, optical depth, and medium texture.";
}

function defaultMicroTextureGuard(carrier: Carrier): string {
  const mediumPhrase = MEDIUM_GUARD_MAP[carrier] ?? MEDIUM_GUARD_MAP.film;
  return `Retain authentic skin micro-texture, natural pores, natural fabric drape and weave, and ${mediumPhrase}.`;
}

export function enforceFourStageStructure(
  rawPrompt: string,
  options: {
    carrier: Carrier;
    lockFraming?: boolean;
    isSurgical?: boolean;
    hasImage2?: boolean;
    image2Role?: ReferenceRole;
  },
): string {
  let text = sanitizeCompiledPrompt(rawPrompt);

  // Stage 1: Ensure explicit Image 1 preservation anchor appears at sentence start
  const hasAnchorPrefix = /^(Using Image 1|In Image 1,|Preserve\b)/i.test(text);
  if (!hasAnchorPrefix) {
    text = `${defaultAnchorSentence(Boolean(options.isSurgical))} ${text}`.trim();
  } else if (!/Image 1/i.test(text.slice(0, 140))) {
    text = `${defaultAnchorSentence(Boolean(options.isSurgical))} ${text}`.trim();
  }

  // Ensure Image 2 single-responsibility role constraint when Image 2 is attached;
  // strip stray Image 2 clauses when no Image 2 is attached.
  if (options.hasImage2) {
    const role: ReferenceRole = options.image2Role ?? "tone_color";
    const roleInstruction = IMAGE2_ROLE_INSTRUCTIONS[role];
    const roleSignature =
      role === "tone_color"
        ? "ONLY—do NOT transfer Image 2"
        : role === "material_wardrobe"
          ? "ONLY—do NOT alter Image 1"
          : "primary identity, perspective, and light-direction master";
    if (!text.includes(roleSignature)) {
      text = `${text.replace(/[.]+$/, "")}. ${roleInstruction}`;
    }
  } else if (/\bImage 2\b/i.test(text)) {
    for (const clause of Object.values(IMAGE2_ROLE_INSTRUCTIONS)) {
      text = text.split(clause).join(" ");
    }
    if (/\bImage 2\b/i.test(text)) {
      text = text
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => !/\bImage 2\b/i.test(sentence))
        .join(" ")
        .trim();
      if (!/^(Using Image 1|In Image 1,|Preserve\b)/i.test(text) || !/Image 1/i.test(text.slice(0, 140))) {
        text = `${defaultAnchorSentence(Boolean(options.isSurgical))} ${text}`.trim();
      }
    }
  }

  // Ensure framing lock when lock_framing or surgical mode is active
  if ((options.lockFraming || options.isSurgical) && !/keep camera framing locked/i.test(text)) {
    text = `${text.replace(/[.]+$/, "")}; keep camera framing locked.`;
  }

  // Stage 3: Ensure explicit Micro-Texture Guard at the closing sentence
  const hasMicroTextureGuard =
    /micro-texture/i.test(text) && /pores|fabric/i.test(text);
  if (!hasMicroTextureGuard) {
    text = `${text.replace(/[.]+$/, "")}. ${defaultMicroTextureGuard(options.carrier)}`;
  }

  return sanitizeCompiledPrompt(text);
}

function describeSeedEnglish(genes: GeneTriad): string {
  return [
    `Primary tonal spine: ${genes.tone_skeleton.label} (${genes.tone_skeleton.cue})`,
    `Color architecture: ${genes.color_topology.label} (${genes.color_topology.cue})`,
    `Causal light behavior: ${genes.light_physics.label} (${genes.light_physics.cue})`,
    `Optical depth cue: ${genes.optic_depth.label} (${genes.optic_depth.cue})`,
    `Single physical medium (${genes.substrate_medium.carrier}): ${genes.substrate_medium.label} (${genes.substrate_medium.cue})`,
    `Aesthetic inspiration: ${genes.aesthetic_catalyst.label}`,
  ].join("; ");
}

export function shortChineseLabelFromSeed(genes: GeneTriad): string {
  // Derive a concise 4-6 Chinese character label from the dominant genes
  const tone = genes.tone_skeleton.label.replace(/[^\u4e00-\u9fa5]/g, "");
  const color = genes.color_topology.label.replace(/[^\u4e00-\u9fa5]/g, "");
  const candidate = `${color.slice(0, 2)}${tone.slice(0, 3)}`;
  if (candidate.length >= 4 && candidate.length <= 6) {
    return candidate;
  }
  return (tone.slice(0, 5) || "暗房特调").slice(0, 6);
}

export function buildPreliminaryPlanSlots(
  req: PlanRequest,
  seeds: SampledSeed[],
): PlanPreliminarySlot[] {
  if (req.mode === "surgical") {
    return [
      {
        slot: 1,
        preliminaryLabel: "精确直修",
        tierRole: "精确手术直修",
        carrier: "digital",
        rawGeneIds: ALL_AXES.map((a) => DEFAULT_FALLBACK_GENES[a].id),
        genes: DEFAULT_FALLBACK_GENES,
      },
    ];
  }

  if (req.mode === "recipe" && req.recipe) {
    const carrier = req.recipe.carrier ?? "film";
    return [
      {
        slot: 1,
        preliminaryLabel:
          req.recipe.label || req.recipe.name || "私人配方",
        tierRole: "私人配方直出",
        carrier,
        rawGeneIds: ALL_AXES.map((a) => req.recipe!.genes[a].id),
        genes: req.recipe.genes,
      },
    ];
  }

  if (req.mode === "refine" && req.baseProposal) {
    return [
      {
        slot: 1,
        preliminaryLabel: req.baseProposal.label,
        tierRole: req.baseProposal.tierRole,
        carrier: req.baseProposal.carrier,
        rawGeneIds: [...req.baseProposal.rawGeneIds],
        genes: req.baseProposal.genes,
      },
    ];
  }

  return seeds.slice(0, 3).map((seed, index) => ({
    slot: (index + 1) as 1 | 2 | 3,
    preliminaryLabel: shortChineseLabelFromSeed(seed.genes),
    tierRole: seed.tierRole,
    carrier: seed.carrier,
    rawGeneIds: seed.rawGeneIds,
    genes: seed.genes,
  }));
}

export function compileFallbackPrompt(
  req: PlanRequest,
  seed?: SampledSeed,
): string {
  const hasImage2 = Boolean(req.image2PreviewBase64);
  const lockFraming =
    req.mode === "surgical" || Boolean(req.tweakPills?.includes("lock_framing"));

  if (req.mode === "surgical") {
    const op =
      req.surgicalInstruction?.trim() ||
      "perform only the requested localized cleanup";
    const image2Clause = hasImage2
      ? ` ${IMAGE2_ROLE_INSTRUCTIONS[req.image2Role ?? "tone_color"]}`
      : "";
    const raw = `In Image 1, apply a strict delta-only edit: ${op}, reconstructing any occluded area seamlessly along existing perspective, lighting direction, and depth of field while leaving the central subject, facial structure, and all non-target regions untouched.${image2Clause} Keep camera framing locked. Retain authentic skin micro-texture, natural pores, natural fabric drape and weave, and coherent full-frame optical sensor micro-texture across a single unified light world.`;
    return enforceFourStageStructure(raw, {
      carrier: "digital",
      lockFraming: true,
      isSurgical: true,
      hasImage2,
      image2Role: req.image2Role,
    });
  }

  if (req.mode === "recipe" && req.recipe) {
    const carrier = req.recipe.carrier ?? "film";
    const cleanedRecipePrompt = sanitizeCompiledPrompt(req.recipe.compiledPrompt);
    const raw = `${defaultAnchorSentence(false)} Re-interpret this photograph through the saved darkroom recipe aesthetic (${req.recipe.name}): ${cleanedRecipePrompt} Ground every tonal transition, shadow falloff, and single-${carrier} texture cue directly onto Image 1's existing light sources without altering subject identity or scene geometry.`;
    return enforceFourStageStructure(raw, {
      carrier,
      lockFraming: false,
      hasImage2,
      image2Role: req.image2Role,
    });
  }

  if (req.mode === "refine" && req.baseProposal) {
    const carrier = req.baseProposal.carrier;
    const tweaks: string[] = [];
    for (const pill of req.tweakPills ?? []) {
      if (pill === "borrow_element" && req.borrowedProposal) {
        tweaks.push(
          `Borrow one physically compatible cue from "${req.borrowedProposal.label}" (${req.borrowedProposal.genes.color_topology.cue}; ${req.borrowedProposal.genes.optic_depth.cue}) without breaking the primary medium.`,
        );
      } else {
        tweaks.push(TWEAK_PILL_INSTRUCTIONS[pill]);
      }
    }
    if (req.userInstruction?.trim()) {
      tweaks.push(`Additional darkroom direction: ${req.userInstruction.trim()}.`);
    }
    const raw = `${defaultAnchorSentence(false)} Re-compile from turn-0 Image 1 merging the selected direction (${sanitizeCompiledPrompt(req.baseProposal.compiledPrompt)}) with these refinements: ${tweaks.join(" ") || "preserve the selected light world faithfully."}`;
    return enforceFourStageStructure(raw, {
      carrier,
      lockFraming,
      hasImage2,
      image2Role: req.image2Role,
    });
  }

  // balanced / wild fallback using sampled seed
  const genes = seed?.genes ?? DEFAULT_FALLBACK_GENES;
  const carrier = genes.substrate_medium.carrier;
  const framingClause = lockFraming
    ? "keep camera framing locked"
    : "gently level the horizon or tighten dead margin only if loose, keeping subject proportions and lens perspective intact";

  const raw = `${defaultAnchorSentence(false)} Re-envision the photograph as a single cohesive ${carrier} darkroom exposure built strictly around Image 1's existing light sources: collapse into one dominant proposition (${genes.tone_skeleton.cue}; ${genes.color_topology.cue}) supported by ${genes.light_physics.cue} and ${genes.optic_depth.cue}, while allowing clean shadows appropriate to the scene and ${framingClause}.`;
  return enforceFourStageStructure(raw, {
    carrier,
    lockFraming,
    hasImage2,
    image2Role: req.image2Role,
  });
}

export function buildFlashSystemAndUserPrompt(
  req: PlanRequest,
  seeds: SampledSeed[],
): string {
  const hasImage2 = Boolean(req.image2PreviewBase64);
  const image2Guide = hasImage2
    ? [
        "DUAL-IMAGE RULE (Image 2 is attached):",
        `- Image 1 is ALWAYS the subject/identity/geometry master.`,
        `- ${IMAGE2_ROLE_INSTRUCTIONS[req.image2Role ?? "tone_color"]}`,
        "- Express this ordinal single-responsibility instruction explicitly in compiledPrompt.",
      ].join("\n")
    : "";

  const fourStageRules = [
    "MANDATORY 4-STAGE PROMPT COMPILER RULES (V5):",
    "1. Stage 1 — Explicit Preservation Anchor (MUST be sentence 1): Lock Image 1's subject facial bone structure, eye expression, pose proportions, real scene geometry, and any visible text/logos in quotes.",
    "2. Stage 2 — Strict Delta-Only Causal Light World (7:2:1 Collapse): Collapse the direction into 1 dominant tonal/color proposition (70%) + 1-2 physically compatible optical/substrate cues (30%) anchored to existing light sources in Image 1. Write as one causal physical light sentence, NEVER a stacked filter checklist.",
    "   - Single physical medium rule: NEVER mix film halation/anamorphic with print paper fibers or digital sensor cues.",
    "   - Flexible shadows: Allow pure deep blacks for hard/silhouette/stage genres; use subtle physical bounce only when appropriate.",
    "   - Adaptive composition: Gently level horizon or tighten dead margin ONLY when loose, UNLESS framing must stay locked ('keep camera framing locked').",
    "   - Banned buzzwords (NEVER use): 8K, CG, CGI, Octane, Unreal Engine, hyper-detailed, masterpiece, perfect skin, flawless lighting, or (word:1.3) weight syntax.",
    "3. Stage 3 — Micro-Texture Guard (MUST be closing sentence): Explicitly retain authentic skin micro-texture, natural pores, natural fabric drape and weave, and coherent single-medium grain or sensor micro-texture.",
    image2Guide,
  ]
    .filter(Boolean)
    .join("\n");

  if (req.mode === "surgical") {
    return [
      "You are the Marc Photo Darkroom Director compiling a strict Delta-Only surgical edit on Image 1.",
      `Aspect ratio lock: ${req.aspectRatio}.`,
      `User surgical instruction: ${JSON.stringify(req.surgicalInstruction ?? "")}`,
      "Rules: Keep camera framing locked. Describe ONLY the exact removal/local edit and seamless background reconstruction along existing perspective and light direction; protect all non-target subjects and pixels.",
      fourStageRules,
      "Return ONLY valid JSON matching:",
      `{ "proposals": [ { "slot": 1, "label": "4-6 Chinese chars", "compiledPrompt": "..." } ] }`,
    ].join("\n\n");
  }

  if (req.mode === "recipe" && req.recipe) {
    return [
      "You are the Marc Photo Darkroom Director adapting a saved darkroom recipe onto a new original photograph (Image 1).",
      `Aspect ratio lock: ${req.aspectRatio}.`,
      `Saved recipe name: ${JSON.stringify(req.recipe.name)}`,
      `Saved recipe carrier: ${req.recipe.carrier}`,
      `Saved recipe style anchor: ${describeSeedEnglish(req.recipe.genes)}`,
      `Saved recipe prompt reference: ${JSON.stringify(req.recipe.compiledPrompt)}`,
      "Task: Inspect Image 1's actual light sources, subject skin/wardrobe, and geometry, then re-compile a fresh 4-stage English prompt adapting this saved recipe naturally onto Image 1 without identity drift.",
      fourStageRules,
      "Return ONLY valid JSON matching:",
      `{ "proposals": [ { "slot": 1, "label": "4-6 Chinese chars", "compiledPrompt": "..." } ] }`,
    ].join("\n\n");
  }

  if (req.mode === "refine" && req.baseProposal) {
    const pillText = (req.tweakPills ?? [])
      .map((p) => `- ${p}: ${TWEAK_PILL_INSTRUCTIONS[p]}`)
      .join("\n");
    const borrowText = req.borrowedProposal
      ? `Borrowed proposal ("${req.borrowedProposal.label}"): ${describeSeedEnglish(req.borrowedProposal.genes)}`
      : "";
    return [
      "You are the Marc Photo Darkroom Director performing a single-turn merge back onto turn-0 Image 1.",
      `Aspect ratio lock: ${req.aspectRatio}.`,
      `Base direction ("${req.baseProposal.label}", carrier=${req.baseProposal.carrier}): ${req.baseProposal.compiledPrompt}`,
      pillText ? `Requested tweak pills:\n${pillText}` : "",
      borrowText,
      req.userInstruction?.trim()
        ? `User voice/text refinement: ${JSON.stringify(req.userInstruction.trim())}`
        : "",
      "CRITICAL: Compile ONE fresh unified prompt targeting turn-0 Image 1 that merges the base direction with all tweaks and instructions cleanly.",
      fourStageRules,
      "Return ONLY valid JSON matching:",
      `{ "proposals": [ { "slot": 1, "label": "4-6 Chinese chars", "compiledPrompt": "..." } ] }`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  // balanced / wild (optionally scoped)
  const seedBlocks = seeds
    .map(
      (s) =>
        `Slot ${s.slot} [${s.tierRole} | carrier=${s.carrier}]: ${describeSeedEnglish(s.genes)}`,
    )
    .join("\n");

  return [
    `You are the Marc Photo Darkroom Director inspecting Image 1 (${req.aspectRatio}) to compile 3 visually distinct, physically grounded darkroom proposals.`,
    req.scope ? `Active aesthetic quadrant scope: ${req.scope}.` : "",
    `Sampling mode: ${req.mode}.`,
    "Do NOT list all 6 axes mechanically; perform 7:2:1 collapse tailored to Image 1's actual light sources, subject skin/materials, and spatial depth. Ensure the 3 proposals differ substantially across tone, color topology, and light/medium behavior.",
    "Sampled orthogonal seeds:\n" + seedBlocks,
    fourStageRules,
    "Return ONLY valid JSON matching:",
    `{ "proposals": [ { "slot": 1, "label": "4-6 Chinese chars", "compiledPrompt": "..." }, { "slot": 2, "label": "...", "compiledPrompt": "..." }, { "slot": 3, "label": "...", "compiledPrompt": "..." } ] }`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildFlashPlanRequest(
  req: PlanRequest,
  seeds: SampledSeed[],
): Record<string, unknown> {
  const promptText = buildFlashSystemAndUserPrompt(req, seeds);
  const parts: Array<Record<string, unknown>> = [
    { text: promptText },
    {
      inlineData: {
        mimeType: req.image1MimeType,
        data: stripLeadingStripPrefix(req.image1PreviewBase64 ?? ""),
      },
    },
  ];

  if (req.image2PreviewBase64) {
    parts.push({
      inlineData: {
        mimeType: req.image2MimeType ?? "image/jpeg",
        data: stripLeadingStripPrefix(req.image2PreviewBase64),
      },
    });
  }

  return {
    contents: [
      {
        role: "user",
        parts,
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.7,
      thinkingConfig: {
        thinkingBudget: 0,
      },
    },
  };
}

export function extractFlashJsonText(geminiResponse: unknown): string | null {
  if (!geminiResponse || typeof geminiResponse !== "object") {
    return null;
  }
  const resp = geminiResponse as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: unknown }> };
    }>;
  };
  const parts = resp.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return null;
  }
  for (const part of parts) {
    if (typeof part?.text === "string" && part.text.trim()) {
      return part.text.trim();
    }
  }
  return null;
}

function normalizeLabel(rawLabel: unknown, fallback: string): string {
  if (typeof rawLabel === "string") {
    const trimmed = rawLabel.trim();
    if (trimmed.length >= 2) {
      return trimmed.slice(0, 12);
    }
  }
  return fallback;
}

export interface RawFlashProposal {
  slot?: unknown;
  label?: unknown;
  compiledPrompt?: unknown;
}

/**
 * Incrementally extracts completed JSON objects inside the `"proposals": [ ... ]`
 * array from a partially streamed Gemini Flash response buffer.
 */
export function extractCompletedProposalObjects(buffer: string): {
  items: RawFlashProposal[];
  hasProposalsArray: boolean;
} {
  const items: RawFlashProposal[] = [];
  const keyMatch = /"proposals"\s*:\s*\[/.exec(buffer);
  if (!keyMatch) {
    return { items, hasProposalsArray: false };
  }

  const arrayStart = keyMatch.index + keyMatch[0].length;
  let inString = false;
  let escaped = false;
  let depth = 0;
  let objStart = -1;

  for (let i = arrayStart; i < buffer.length; i++) {
    const ch = buffer[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) {
        objStart = i;
      }
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && objStart !== -1) {
          const slice = buffer.slice(objStart, i + 1);
          objStart = -1;
          try {
            const parsed = JSON.parse(slice) as RawFlashProposal;
            if (parsed && typeof parsed === "object") {
              items.push(parsed);
            }
          } catch {
            // Skip malformed partial chunk; full finalizer will recover at stream end
          }
        }
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }

  return { items, hasProposalsArray: true };
}

function parseFlashProposalsJson(raw: string): RawFlashProposal[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  const candidates: string[] = [];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  const strippedFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  candidates.push(strippedFence);

  const firstBrace = strippedFence.indexOf("{");
  const lastBrace = strippedFence.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(strippedFence.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate) as { proposals?: unknown };
      if (Array.isArray(obj?.proposals)) {
        return obj.proposals as RawFlashProposal[];
      }
    } catch {
      // try next candidate
    }
  }

  return [];
}

export function finalizeSinglePlanProposal(
  req: PlanRequest,
  flashItem: RawFlashProposal | undefined,
  slotIndex: number,
  seeds: SampledSeed[],
): DirectorProposal {
  const hasImage2 = Boolean(req.image2PreviewBase64);
  const lockFraming =
    req.mode === "surgical" || Boolean(req.tweakPills?.includes("lock_framing"));

  if (req.mode === "surgical") {
    const promptCandidate =
      typeof flashItem?.compiledPrompt === "string" &&
      flashItem.compiledPrompt.trim().length > 20
        ? enforceFourStageStructure(flashItem.compiledPrompt, {
            carrier: "digital",
            lockFraming: true,
            isSurgical: true,
            hasImage2,
            image2Role: req.image2Role,
          })
        : compileFallbackPrompt(req);

    return {
      id: crypto.randomUUID(),
      slot: 1,
      label: normalizeLabel(flashItem?.label, "精确直修"),
      tierRole: "精确手术直修",
      carrier: "digital",
      rawGeneIds: ALL_AXES.map((a) => DEFAULT_FALLBACK_GENES[a].id),
      genes: DEFAULT_FALLBACK_GENES,
      compiledPrompt: promptCandidate,
    };
  }

  if (req.mode === "recipe" && req.recipe) {
    const carrier = req.recipe.carrier ?? "film";
    const promptCandidate =
      typeof flashItem?.compiledPrompt === "string" &&
      flashItem.compiledPrompt.trim().length > 20
        ? enforceFourStageStructure(flashItem.compiledPrompt, {
            carrier,
            lockFraming,
            hasImage2,
            image2Role: req.image2Role,
          })
        : compileFallbackPrompt(req);

    return {
      id: crypto.randomUUID(),
      slot: 1,
      label: normalizeLabel(
        flashItem?.label,
        req.recipe.label || req.recipe.name || "私人配方",
      ),
      tierRole: "私人配方直出",
      carrier,
      rawGeneIds: ALL_AXES.map((a) => req.recipe!.genes[a].id),
      genes: req.recipe.genes,
      compiledPrompt: promptCandidate,
    };
  }

  if (req.mode === "refine" && req.baseProposal) {
    const carrier = req.baseProposal.carrier;
    const promptCandidate =
      typeof flashItem?.compiledPrompt === "string" &&
      flashItem.compiledPrompt.trim().length > 20
        ? enforceFourStageStructure(flashItem.compiledPrompt, {
            carrier,
            lockFraming,
            hasImage2,
            image2Role: req.image2Role,
          })
        : compileFallbackPrompt(req);

    return {
      id: crypto.randomUUID(),
      slot: 1,
      label: normalizeLabel(flashItem?.label, req.baseProposal.label),
      tierRole: req.baseProposal.tierRole,
      carrier,
      rawGeneIds: [...req.baseProposal.rawGeneIds],
      genes: req.baseProposal.genes,
      compiledPrompt: promptCandidate,
    };
  }

  const seed = seeds[slotIndex] ?? seeds[0];
  const slot = (slotIndex + 1) as 1 | 2 | 3;
  const fallbackLabel = shortChineseLabelFromSeed(seed.genes);
  const compiledPrompt =
    typeof flashItem?.compiledPrompt === "string" &&
    flashItem.compiledPrompt.trim().length > 20
      ? enforceFourStageStructure(flashItem.compiledPrompt, {
          carrier: seed.carrier,
          lockFraming,
          hasImage2,
          image2Role: req.image2Role,
        })
      : compileFallbackPrompt(req, seed);

  return {
    id: crypto.randomUUID(),
    slot,
    label: normalizeLabel(flashItem?.label, fallbackLabel),
    tierRole: seed.tierRole,
    carrier: seed.carrier,
    rawGeneIds: seed.rawGeneIds,
    genes: seed.genes,
    compiledPrompt,
  };
}

export function finalizePlanProposals(
  req: PlanRequest,
  rawFlashData: unknown,
  seeds: SampledSeed[],
): DirectorProposal[] {
  let parsedProposals: RawFlashProposal[] = [];

  if (typeof rawFlashData === "string") {
    parsedProposals = parseFlashProposalsJson(rawFlashData);
  } else if (
    rawFlashData &&
    typeof rawFlashData === "object" &&
    Array.isArray((rawFlashData as { proposals?: unknown }).proposals)
  ) {
    parsedProposals = (rawFlashData as { proposals: RawFlashProposal[] }).proposals;
  }

  if (
    req.mode === "surgical" ||
    (req.mode === "recipe" && req.recipe) ||
    (req.mode === "refine" && req.baseProposal)
  ) {
    return [finalizeSinglePlanProposal(req, parsedProposals[0], 0, seeds)];
  }

  // balanced / wild -> 3 proposals matching seeds
  return seeds.slice(0, 3).map((_, index) => {
    const slot = (index + 1) as 1 | 2 | 3;
    const exactMatch = parsedProposals.find((p) => Number(p?.slot) === slot);
    const indexedCandidate = parsedProposals[index];
    const positionalFallback =
      indexedCandidate &&
      (indexedCandidate.slot === undefined ||
        indexedCandidate.slot === null ||
        Number(indexedCandidate.slot) === slot)
        ? indexedCandidate
        : undefined;
    return finalizeSinglePlanProposal(
      req,
      exactMatch ?? positionalFallback,
      index,
      seeds,
    );
  });
}
