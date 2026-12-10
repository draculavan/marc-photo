import { describe, expect, it } from "vitest";
import type {
  DirectorProposal,
  PlanRequest,
  ReferenceRole,
  TweakPillId,
} from "../../shared/contracts.ts";
import {
  BANNED_BUZZWORDS,
  IMAGE2_ROLE_INSTRUCTIONS,
  buildFlashPlanRequest,
  buildFlashSystemAndUserPrompt,
  buildPreliminaryPlanSlots,
  compileFallbackPrompt,
  enforceFourStageStructure,
  extractCompletedProposalObjects,
  extractFlashJsonText,
  finalizePlanProposals,
  finalizeSinglePlanProposal,
  sanitizeCompiledPrompt,
} from "../../worker/director/prompt-compiler.ts";
import { sampleSeeds } from "../../worker/director/style-dice.ts";

function makeBaseProposal(overrides?: Partial<DirectorProposal>): DirectorProposal {
  const seed = sampleSeeds({ count: 3, mode: "balanced" }).seeds[0];
  return {
    id: "prop-base-1",
    slot: 1,
    label: "暖金负片",
    tierRole: seed.tierRole,
    carrier: seed.carrier,
    rawGeneIds: seed.rawGeneIds,
    genes: seed.genes,
    compiledPrompt:
      "Using Image 1 as the strict photographic reference, preserve the performer's exact facial bone structure and pose; let stage tungsten lights bloom gently into warm amber highlights with deep neutral shadows. Retain authentic skin micro-texture, natural pores, and organic film grain.",
    ...overrides,
  };
}

function makeSecondProposal(): DirectorProposal {
  const seed = sampleSeeds({ count: 3, mode: "wild" }).seeds[0];
  return {
    id: "prop-borrow-2",
    slot: 2,
    label: "青灰冷调",
    tierRole: seed.tierRole,
    carrier: seed.carrier,
    rawGeneIds: seed.rawGeneIds,
    genes: seed.genes,
    compiledPrompt:
      "Using Image 1 as the strict photographic reference, shift ambient shadow tones toward slate-blue dusk with subtle halation on specular edges. Retain authentic skin micro-texture and film grain.",
  };
}

describe("prompt-compiler.ts — 4-stage sanitization & buzzword removal", () => {
  it("strips all forbidden 3D/AI buzzwords and (style:1.3) weight syntax", () => {
    const dirty =
      "Using Image 1, create a (cinematic style:1.3) masterpiece with (dramatic lighting:0.85), 8K, CG, CGI, Octane, Octane Render, Unreal Engine, hyper-detailed, hyperdetailed, perfect skin, and flawless lighting.";

    const cleaned = sanitizeCompiledPrompt(dirty);

    expect(cleaned).toContain("cinematic style");
    expect(cleaned).toContain("dramatic lighting");
    expect(cleaned).not.toMatch(/\([^()]+:\s*\d+(?:\.\d+)?\)/);
    for (const term of BANNED_BUZZWORDS) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(cleaned).not.toMatch(new RegExp(`\\b${escaped}\\b`, "i"));
    }
    expect(cleaned).not.toContain(", ,");
  });

  it("enforces Stage 1 Image 1 anchor, framing lock, and Stage 3 Micro-Texture Guard", () => {
    const raw =
      "Apply warm tungsten lighting and (film glow:1.25) in 8K Octane Render with hyper-detailed perfect skin.";
    const enforced = enforceFourStageStructure(raw, {
      carrier: "film",
      lockFraming: true,
    });

    // Stage 1 at start
    expect(enforced.startsWith("Using Image 1")).toBe(true);
    // Sanitized buzzwords & weight syntax
    expect(enforced).not.toMatch(/\b(8K|Octane|hyper-detailed|perfect skin)\b/i);
    expect(enforced).not.toContain(":1.25");
    // Framing lock
    expect(enforced).toMatch(/keep camera framing locked/i);
    // Stage 3 Micro-Texture Guard
    expect(enforced).toMatch(/micro-texture/i);
    expect(enforced).toMatch(/pores/i);
    expect(enforced).toMatch(/film emulsion grain/i);
  });

  it("finalizes Flash JSON output while sanitizing any leaked buzzwords", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const req: PlanRequest = {
      mode: "balanced",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
    };

    const flashPayload = JSON.stringify({
      proposals: [
        {
          slot: 1,
          label: "暖金负片",
          compiledPrompt:
            "Grade shadows to deep charcoal with (warm rim:1.3), 8K masterpiece flawless lighting.",
        },
        {
          slot: 2,
          label: "银盐灰阶",
          compiledPrompt:
            "Using Image 1, preserve exact bone structure; render monochrome silver gelatin tones in Unreal Engine.",
        },
        {
          slot: 3,
          label: "霓虹冷翠",
          compiledPrompt:
            "Shift ambient shadows to cool jade with hyper-detailed perfect skin.",
        },
      ],
    });

    const proposals = finalizePlanProposals(req, flashPayload, seeds);
    expect(proposals).toHaveLength(3);
    for (const prop of proposals) {
      expect(prop.compiledPrompt.startsWith("Using Image 1")).toBe(true);
      expect(prop.compiledPrompt).toMatch(/micro-texture/i);
      expect(prop.compiledPrompt).not.toMatch(
        /\b(8K|masterpiece|flawless lighting|Unreal Engine|hyper-detailed|perfect skin)\b/i,
      );
      expect(prop.compiledPrompt).not.toContain(":1.3");
    }
  });
});

describe("prompt-compiler.ts — refine mode", () => {
  it("merges baseProposal, all tweakPills, borrowedProposal, and userInstruction targeting turn-0 Image 1", () => {
    const baseProposal = makeBaseProposal();
    const borrowedProposal = makeSecondProposal();
    const allPills: TweakPillId[] = [
      "deeper_shadows",
      "softer_highlights",
      "finer_grain",
      "lock_framing",
      "borrow_element",
    ];

    const req: PlanRequest = {
      mode: "refine",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
      baseProposal,
      tweakPills: allPills,
      borrowedProposal,
      userInstruction: "Keep the amber rim on the hair slightly warmer",
    };

    const flashPrompt = buildFlashSystemAndUserPrompt(req, []);
    expect(flashPrompt).toContain("turn-0 Image 1");
    expect(flashPrompt).toContain(baseProposal.label);
    expect(flashPrompt).toContain("deeper_shadows");
    expect(flashPrompt).toContain("softer_highlights");
    expect(flashPrompt).toContain("finer_grain");
    expect(flashPrompt).toContain("lock_framing");
    expect(flashPrompt).toContain("borrow_element");
    expect(flashPrompt).toContain(borrowedProposal.label);
    expect(flashPrompt).toContain("Keep the amber rim on the hair slightly warmer");

    const fallbackCompiled = compileFallbackPrompt(req);
    expect(fallbackCompiled.startsWith("Using Image 1")).toBe(true);
    expect(fallbackCompiled).toMatch(/Deepen shadow density/i);
    expect(fallbackCompiled).toMatch(/Soften specular highlight roll-off/i);
    expect(fallbackCompiled).toMatch(/finer, subtler micro-grain/i);
    expect(fallbackCompiled).toMatch(/keep camera framing locked/i);
    expect(fallbackCompiled).toContain(borrowedProposal.label);
    expect(fallbackCompiled).toContain("Keep the amber rim on the hair slightly warmer");
    expect(fallbackCompiled).toMatch(/micro-texture/i);

    const finalized = finalizePlanProposals(req, null, []);
    expect(finalized).toHaveLength(1);
    expect(finalized[0].slot).toBe(1);
    expect(finalized[0].carrier).toBe(baseProposal.carrier);
    expect(finalized[0].compiledPrompt).toMatch(/keep camera framing locked/i);
  });
});

describe("prompt-compiler.ts — surgical mode & Image 2 single-responsibility across modes", () => {
  it("enforces strict Delta-Only + framing lock in surgical mode", () => {
    const req: PlanRequest = {
      mode: "surgical",
      aspectRatio: "3:2",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
      surgicalInstruction: "Remove the bystander in the background on the left",
    };

    const flashPrompt = buildFlashSystemAndUserPrompt(req, []);
    expect(flashPrompt).toMatch(/Delta-Only/i);
    expect(flashPrompt).toMatch(/Keep camera framing locked/i);
    expect(flashPrompt).toContain("Remove the bystander in the background on the left");

    const fallback = compileFallbackPrompt(req);
    expect(fallback).toMatch(/Image 1/);
    expect(fallback).toMatch(/delta-only/i);
    expect(fallback).toMatch(/keep camera framing locked/i);
    expect(fallback).toContain("Remove the bystander in the background on the left");
    expect(fallback).toMatch(/micro-texture/i);

    // Even when Flash returns a prompt missing framing lock, finalizePlanProposals enforces it
    const finalized = finalizePlanProposals(
      req,
      JSON.stringify({
        proposals: [
          {
            slot: 1,
            label: "移除背景路人",
            compiledPrompt:
              "In Image 1, remove ONLY the left bystander and reconstruct the brick wall seamlessly.",
          },
        ],
      }),
      [],
    );
    expect(finalized).toHaveLength(1);
    expect(finalized[0].tierRole).toBe("精确手术直修");
    expect(finalized[0].compiledPrompt).toMatch(/keep camera framing locked/i);
    expect(finalized[0].compiledPrompt).toMatch(/micro-texture/i);
  });

  it("emits single-responsibility Image 2 instructions for tone_color, material_wardrobe, and composite across modes", () => {
    const roles: ReferenceRole[] = ["tone_color", "material_wardrobe", "composite"];
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const baseProposal = makeBaseProposal();

    for (const role of roles) {
      const expectedClause = IMAGE2_ROLE_INSTRUCTIONS[role];

      const modeRequests: PlanRequest[] = [
        {
          mode: "balanced",
          aspectRatio: "2:3",
          image1PreviewBase64: "data:image/jpeg;base64,AAAA",
          image1MimeType: "image/jpeg",
          image2PreviewBase64: "data:image/jpeg;base64,BBBB",
          image2MimeType: "image/jpeg",
          image2Role: role,
        },
        {
          mode: "wild",
          scope: "暗调舞台",
          aspectRatio: "2:3",
          image1PreviewBase64: "AAAA",
          image1MimeType: "image/jpeg",
          image2PreviewBase64: "BBBB",
          image2MimeType: "image/jpeg",
          image2Role: role,
        },
        {
          mode: "refine",
          aspectRatio: "2:3",
          image1PreviewBase64: "AAAA",
          image1MimeType: "image/jpeg",
          image2PreviewBase64: "BBBB",
          image2MimeType: "image/jpeg",
          image2Role: role,
          baseProposal,
          tweakPills: ["deeper_shadows"],
        },
        {
          mode: "surgical",
          aspectRatio: "2:3",
          image1PreviewBase64: "AAAA",
          image1MimeType: "image/jpeg",
          image2PreviewBase64: "BBBB",
          image2MimeType: "image/jpeg",
          image2Role: role,
          surgicalInstruction: "Apply reference treatment cleanly",
        },
      ];

      for (const req of modeRequests) {
        // 1. Flash payload attaches both Image 1 and Image 2 inlineData with data: prefix stripped
        const flashBody = buildFlashPlanRequest(req, seeds) as {
          contents: Array<{ parts: Array<{ text?: string; inlineData?: { data: string } }> }>;
        };
        const inlineParts = flashBody.contents[0].parts.filter((p) => p.inlineData);
        expect(inlineParts).toHaveLength(2);
        expect(inlineParts[0].inlineData?.data).toBe("AAAA");
        expect(inlineParts[1].inlineData?.data).toBe("BBBB");

        // 2. System/user prompt specifies exact single-responsibility Image 2 rule
        const sysPrompt = buildFlashSystemAndUserPrompt(req, seeds);
        expect(sysPrompt).toContain(expectedClause);

        // 3. Fallback compiledPrompt embeds the role-specific Image 2 instruction
        const fallback = compileFallbackPrompt(req, seeds[0]);
        expect(fallback).toContain(expectedClause.replace(/\.$/, ""));

        // 4. Even if mocked Flash output omitted Image 2, finalizePlanProposals injects it
        const finalized = finalizePlanProposals(
          req,
          JSON.stringify({
            proposals: [
              {
                slot: 1,
                label: "参考测试",
                compiledPrompt:
                  "Using Image 1 as the strict photographic reference, preserve subject identity and adjust lighting.",
              },
            ],
          }),
          seeds,
        );
        expect(finalized[0].compiledPrompt).toContain(expectedClause.replace(/\.$/, ""));
      }
    }
  });
});

describe("prompt-compiler.ts — recipe mode & response extraction", () => {
  it("builds a single-step recipe prompt targeting the new Image 1", () => {
    const base = makeBaseProposal();
    const req: PlanRequest = {
      mode: "recipe",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
      recipe: {
        id: "rec-1",
        name: "我的暗金胶片",
        label: "暗金负片",
        carrier: base.carrier,
        genes: base.genes,
        compiledPrompt:
          "Warm amber tungsten rim light with deep obsidian shadows and (organic grain:1.2) in 8K.",
      },
    };

    const flashPrompt = buildFlashSystemAndUserPrompt(req, []);
    expect(flashPrompt).toContain("Image 1");
    expect(flashPrompt).toContain("我的暗金胶片");

    const fallback = compileFallbackPrompt(req);
    expect(fallback.startsWith("Using Image 1")).toBe(true);
    expect(fallback).toContain("Image 1's existing light sources");
    expect(fallback).not.toMatch(/\b8K\b/i);
    expect(fallback).not.toContain(":1.2");
    expect(fallback).toMatch(/micro-texture/i);

    const finalized = finalizePlanProposals(req, null, []);
    expect(finalized).toHaveLength(1);
    expect(finalized[0].tierRole).toBe("私人配方直出");
    expect(finalized[0].carrier).toBe(base.carrier);
    expect(finalized[0].genes).toEqual(base.genes);
    expect(finalized[0].compiledPrompt.startsWith("Using Image 1")).toBe(true);
  });

  it("extracts text part from Gemini response cleanly", () => {
    expect(extractFlashJsonText(null)).toBeNull();
    expect(extractFlashJsonText({ candidates: [] })).toBeNull();
    expect(
      extractFlashJsonText({
        candidates: [{ content: { parts: [{ text: '  {"proposals":[]}  ' }] } }],
      }),
    ).toBe('{"proposals":[]}');
  });

  it("sets thinkingConfig.thinkingBudget = 0 on gemini-3.5-flash plan request", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const req: PlanRequest = {
      mode: "balanced",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
    };

    const flashReq = buildFlashPlanRequest(req, seeds) as {
      generationConfig: {
        responseMimeType: string;
        temperature: number;
        thinkingConfig?: { thinkingBudget: number };
      };
    };

    expect(flashReq.generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 0,
    });
  });

  it("builds 0ms preliminary slots and incrementally parses streamed JSON proposal items", () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const req: PlanRequest = {
      mode: "balanced",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
    };

    const prelim = buildPreliminaryPlanSlots(req, seeds);
    expect(prelim).toHaveLength(3);
    expect(prelim.map((s) => s.slot)).toEqual([1, 2, 3]);
    for (const item of prelim) {
      expect(item.preliminaryLabel.length).toBeGreaterThanOrEqual(2);
      expect(item.rawGeneIds).toHaveLength(6);
    }

    // Partial chunk: slot 1 is complete (even with escaped quotes & braces inside string), slot 2 is incomplete
    const partialBuffer =
      '```json\n{"proposals":[{"slot":1,"label":"暗金舞台","compiledPrompt":"Grade \\"{stage}\\" warm tungsten in 8K."},{"slot":2,"label":"银盐';
    const step1 = extractCompletedProposalObjects(partialBuffer);
    expect(step1.hasProposalsArray).toBe(true);
    expect(step1.items).toHaveLength(1);
    expect(step1.items[0].slot).toBe(1);

    const finalized1 = finalizeSinglePlanProposal(req, step1.items[0], 0, seeds);
    expect(finalized1.slot).toBe(1);
    expect(finalized1.label).toBe("暗金舞台");
    expect(finalized1.compiledPrompt).not.toMatch(/\b8K\b/i);
    expect(finalized1.compiledPrompt).toMatch(/^Using Image 1/);
  });
});
