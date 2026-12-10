import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const REPO_ROOT = process.cwd();
const DEV_VARS_PATH = path.join(REPO_ROOT, ".dev.vars");
const SAMPLE_PHOTO_PATH =
  process.env.SAMPLE_PHOTO_PATH ||
  path.join(REPO_ROOT, "samples", "portrait.jpg");
const TMP_DIR = path.join(REPO_ROOT, "tmp");

function loadDevVars(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`.dev.vars not found at ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const vars = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    vars[key] = val;
  }
  return vars;
}

function parseImageDimensions(buf) {
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      format: "png",
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // WebP RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunkType = buf.toString("ascii", 12, 16);
    if (chunkType === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: "webp", width, height };
    }
    if (chunkType === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { format: "webp", width, height };
    }
    if (chunkType === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { format: "webp", width, height };
    }
  }

  // JPEG SOI: FF D8
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset++;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset++;
      // Standalone markers without length
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      // SOF markers: C0..C3, C5..C7, C9..CB, CD..CF
      const isSOF =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSOF && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { format: "jpg", width, height };
      }
      offset += segLen;
    }
  }

  throw new Error("Unsupported or corrupted image buffer; unable to parse dimensions");
}

function extFromMime(mimeType, fallbackFormat) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return fallbackFormat || "bin";
}

async function callGemini({ apiKey, model, body }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const t0 = performance.now();
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(body),
  });
  const latencyMs = Math.round(performance.now() - t0);
  const rawText = await resp.text();
  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    // leave null
  }
  return {
    ok: resp.ok,
    status: resp.status,
    latencyMs,
    rawText,
    json,
  };
}

async function testFlashPlan({ apiKey, imageBase64 }) {
  console.log("\n=== [Gate 1A] gemini-3.5-flash Vision + JSON Plan ===");
  const prompt = [
    "You are Marc Photo Darkroom Director.",
    "Inspect the attached 2:3 live concert portrait and return a strict JSON object:",
    "{",
    '  "proposals": [',
    '    { "slot": 1, "label": "4-6 Chinese chars", "compiledPrompt": "English 3-stage darkroom grading prompt (Anchor -> Delta-Only -> Micro-Texture Guard)" },',
    '    { "slot": 2, "label": "...", "compiledPrompt": "..." },',
    '    { "slot": 3, "label": "...", "compiledPrompt": "..." }',
    "  ]",
    "}",
    "Rules: Anchor facial bone structure, expression, pose, and scene geometry; use Delta-Only lighting/tonal grading without 3D/AI buzzwords; close with skin/fabric micro-texture preservation.",
  ].join("\n");

  const res = await callGemini({
    apiKey,
    model: "gemini-3.5-flash",
    body: {
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: "image/jpeg",
                data: imageBase64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.7,
      },
    },
  });

  if (!res.ok) {
    throw new Error(
      `gemini-3.5-flash failed (${res.status}): ${res.rawText.slice(0, 800)}`
    );
  }

  const parts = res.json?.candidates?.[0]?.content?.parts ?? [];
  const textPart = parts.find((p) => typeof p.text === "string")?.text;
  if (!textPart) {
    throw new Error(
      `gemini-3.5-flash returned no text part: ${res.rawText.slice(0, 800)}`
    );
  }

  const parsed = JSON.parse(textPart);
  if (!Array.isArray(parsed.proposals) || parsed.proposals.length !== 3) {
    throw new Error(
      `gemini-3.5-flash returned invalid proposals array: ${textPart.slice(0, 800)}`
    );
  }

  for (const p of parsed.proposals) {
    if (!p.label || !p.compiledPrompt || typeof p.compiledPrompt !== "string") {
      throw new Error(`Invalid proposal item: ${JSON.stringify(p)}`);
    }
  }

  console.log(
    `[PASS] gemini-3.5-flash | status=${res.status} | latency=${res.latencyMs}ms | proposals=${parsed.proposals.length}`
  );
  for (const p of parsed.proposals) {
    console.log(`  - slot ${p.slot} [${p.label}]: ${p.compiledPrompt.slice(0, 120)}...`);
  }

  return parsed.proposals;
}

async function testImageRender({
  apiKey,
  model,
  tier,
  aspectRatio,
  compiledPrompt,
  imageBase64,
  outStem,
}) {
  console.log(`\n=== [Gate 1B:${tier}] ${model} (${aspectRatio}, ${tier}) ===`);

  const modalitiesToTry = [["IMAGE"], ["TEXT", "IMAGE"]];
  const notes = [];

  for (const responseModalities of modalitiesToTry) {
    const res = await callGemini({
      apiKey,
      model,
      body: {
        contents: [
          {
            role: "user",
            parts: [
              { text: compiledPrompt },
              {
                inlineData: {
                  mimeType: "image/jpeg",
                  data: imageBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          responseModalities,
          imageConfig: {
            aspectRatio,
            imageSize: tier,
          },
        },
      },
    });

    if (!res.ok) {
      const msg = `modalities=${JSON.stringify(responseModalities)} -> HTTP ${res.status}: ${res.rawText.slice(0, 500)}`;
      notes.push(msg);
      console.warn(`[WARN] ${msg}`);
      continue;
    }

    const candidate = res.json?.candidates?.[0];
    const finishReason = candidate?.finishReason;
    const parts = candidate?.content?.parts ?? [];
    const imagePart = parts.find((p) => p.inlineData?.data);
    const textParts = parts.filter((p) => typeof p.text === "string").map((p) => p.text);

    if (!imagePart) {
      const msg = `modalities=${JSON.stringify(responseModalities)} -> HTTP ${res.status} without inlineData (finishReason=${finishReason}, text=${JSON.stringify(textParts).slice(0, 200)})`;
      notes.push(msg);
      console.warn(`[WARN] ${msg}`);
      continue;
    }

    const mimeType = imagePart.inlineData.mimeType || "image/png";
    const buf = Buffer.from(imagePart.inlineData.data, "base64");
    const dims = parseImageDimensions(buf);
    const ext = extFromMime(mimeType, dims.format);
    const outPath = path.join(TMP_DIR, `${outStem}.${ext}`);
    fs.writeFileSync(outPath, buf);

    const actualRatio = dims.width / dims.height;
    const expectedRatio = 2 / 3;
    const ratioDelta = Math.abs(actualRatio - expectedRatio);
    if (ratioDelta > 0.03) {
      throw new Error(
        `${model} ${tier} aspect ratio drift! got ${dims.width}x${dims.height} (${actualRatio.toFixed(4)}), expected ~0.6667 (delta=${ratioDelta.toFixed(4)})`
      );
    }

    console.log(
      `[PASS] ${model} (${tier}) | modalities=${JSON.stringify(responseModalities)} | mime=${mimeType} | dims=${dims.width}x${dims.height} | ratio=${actualRatio.toFixed(4)} (delta=${ratioDelta.toFixed(4)}) | bytes=${buf.length} | latency=${res.latencyMs}ms | finishReason=${finishReason} | file=${outPath}`
    );

    return {
      model,
      tier,
      responseModalities,
      mimeType,
      width: dims.width,
      height: dims.height,
      bytes: buf.length,
      latencyMs: res.latencyMs,
      finishReason,
      outPath,
      notes,
    };
  }

  throw new Error(
    `${model} (${tier}) failed for all responseModalities attempts:\n${notes.join("\n")}`
  );
}

async function main() {
  const vars = loadDevVars(DEV_VARS_PATH);
  const apiKey = vars.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing in .dev.vars");
  }
  if (!fs.existsSync(SAMPLE_PHOTO_PATH)) {
    throw new Error(`Read-only sample photo not found: ${SAMPLE_PHOTO_PATH}`);
  }

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const inputBuf = fs.readFileSync(SAMPLE_PHOTO_PATH);
  const inputDims = parseImageDimensions(inputBuf);
  const imageBase64 = inputBuf.toString("base64");

  console.log(
    `Input sample: ${SAMPLE_PHOTO_PATH} (${inputDims.width}x${inputDims.height}, ${(inputBuf.length / 1024).toFixed(1)} KB)`
  );

  const proposals = await testFlashPlan({ apiKey, imageBase64 });

  // Deterministic darkroom grading prompt (also validated by Stage 1A structure)
  const renderPrompt =
    proposals[0]?.compiledPrompt ||
    "Preserve exact facial bone structure, eye expression, pose proportions, microphone, and stage geometry from the original photograph. Apply warm dark-gold stage spotlight contrast with deep neutral obsidian shadows, subtle Kodak Vision3 500T film halation on brass rim highlights, and natural tungsten-to-amber tonal separation. Retain authentic skin pores, stray hairs, and fabric weave with fine organic silver-halide grain.";

  const r1k = await testImageRender({
    apiKey,
    model: "gemini-3.1-flash-image",
    tier: "1K",
    aspectRatio: "2:3",
    compiledPrompt: renderPrompt,
    imageBase64,
    outStem: "gate_1k",
  });

  const r2k = await testImageRender({
    apiKey,
    model: "gemini-3-pro-image",
    tier: "2K",
    aspectRatio: "2:3",
    compiledPrompt: renderPrompt,
    imageBase64,
    outStem: "gate_2k",
  });

  const r4k = await testImageRender({
    apiKey,
    model: "gemini-3-pro-image",
    tier: "4K",
    aspectRatio: "2:3",
    compiledPrompt: renderPrompt,
    imageBase64,
    outStem: "gate_4k",
  });

  console.log("\n=== [Gate 1 Resolution Ladder Check] ===");
  console.log(`1K: ${r1k.width}x${r1k.height} (${r1k.mimeType}, ${r1k.latencyMs}ms)`);
  console.log(`2K: ${r2k.width}x${r2k.height} (${r2k.mimeType}, ${r2k.latencyMs}ms)`);
  console.log(`4K: ${r4k.width}x${r4k.height} (${r4k.mimeType}, ${r4k.latencyMs}ms)`);

  if (!(r2k.width > r1k.width && r2k.height > r1k.height)) {
    throw new Error(
      `Expected 2K (${r2k.width}x${r2k.height}) > 1K (${r1k.width}x${r1k.height})`
    );
  }
  if (!(r4k.width >= r2k.width && r4k.height >= r2k.height)) {
    throw new Error(
      `Expected 4K (${r4k.width}x${r4k.height}) >= 2K (${r2k.width}x${r2k.height})`
    );
  }

  console.log("\nALL G1 ENGINE GATE CHECKS PASSED.");
}

main().catch((err) => {
  console.error("\n[FAIL] G1 Engine Gate failed:", err);
  process.exit(1);
});
