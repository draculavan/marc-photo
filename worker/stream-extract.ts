/**
 * Streaming Gemini image extractor & Base64 range decoder.
 *
 * Designed strictly for Cloudflare Workers/DO Free Plan (10 ms CPU limit):
 * - Never calls JSON.parse() on multi-MB Base64 or thoughtSignature payloads.
 * - Drops multi-MB `thoughtSignature` strings on the fly via native Uint8Array.indexOf().
 * - Keeps only tiny scrubbed metadata JSON (< 32 KB) for finishReason / mimeType / error parsing.
 * - Supports deterministic O(slice) Base64 -> binary JPEG decoding per HTTP Range chunk
 *   so 1K, 2K, and 4K renders each stay well under 2-3 ms CPU per request.
 */

const QUOTE = 0x22; // '"'
const BACKSLASH = 0x5c; // '\'
const COLON = 0x3a; // ':'
const LBRACE = 0x7b; // '{'
const RBRACE = 0x7d; // '}'
const EQUALS = 0x3d; // '='

const B64_LUT = new Int8Array(256).fill(-1);
for (let i = 0; i < 26; i++) {
  B64_LUT[65 + i] = i; // A-Z
  B64_LUT[97 + i] = i + 26; // a-z
}
for (let i = 0; i < 10; i++) {
  B64_LUT[48 + i] = i + 52; // 0-9
}
B64_LUT[43] = 62; // '+'
B64_LUT[47] = 63; // '/'
// URL-safe base64 aliases just in case
B64_LUT[45] = 62; // '-'
B64_LUT[95] = 63; // '_'

const MAX_META_BYTES = 262_144;
const MAX_KEY_BYTES = 32;
const SLASH = 0x2f; // '/'

function isWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function findUnescapedQuote(
  chunk: Uint8Array,
  from: number,
  carryEscaped: boolean,
): { quoteIdx: number; trailingEscaped: boolean } {
  let pos = from;
  while (pos < chunk.length) {
    const qIdx = chunk.indexOf(QUOTE, pos);
    if (qIdx === -1) {
      let backslashes = 0;
      for (let k = chunk.length - 1; k >= from && chunk[k] === BACKSLASH; k--) {
        backslashes++;
      }
      const totalBs =
        backslashes === chunk.length - from && carryEscaped
          ? backslashes + 1
          : backslashes;
      return { quoteIdx: -1, trailingEscaped: (totalBs & 1) === 1 };
    }

    let backslashes = 0;
    let k = qIdx - 1;
    while (k >= from && chunk[k] === BACKSLASH) {
      backslashes++;
      k--;
    }
    if (k < from && carryEscaped) {
      backslashes++;
    }
    if ((backslashes & 1) === 0) {
      return { quoteIdx: qIdx, trailingEscaped: false };
    }
    pos = qIdx + 1;
  }
  return { quoteIdx: -1, trailingEscaped: false };
}

export interface ExtractedGeminiImage {
  mimeType: string;
  base64Chunks: Uint8Array[];
  base64Length: number;
  decodedBytes: number;
  finishReason?: string;
  blockReason?: string;
  textHints: string[];
  error?: { code?: number; message?: string; status?: string };
}

type ExtractorState =
  | "OUTSIDE_STRING"
  | "IN_NORMAL_STRING"
  | "CAPTURE_DATA"
  | "SKIP_SIGNATURE";

interface ParsedMetaSummary {
  nonThoughtInlineIndex: number | null;
  mimeTypesByInlineIndex: string[];
  finishReason?: string;
  blockReason?: string;
  textHints: string[];
  error?: { code?: number; message?: string; status?: string };
}

function parseMetaSummary(metaText: string): ParsedMetaSummary {
  const summary: ParsedMetaSummary = {
    nonThoughtInlineIndex: null,
    mimeTypesByInlineIndex: [],
    textHints: [],
  };

  const jsonPayloads: string[] = [];
  if (/^data:/m.test(metaText)) {
    for (const block of metaText.split(/\r?\n\r?\n/)) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      const joined = dataLines.join("\n").trim();
      if (joined && joined !== "[DONE]") {
        jsonPayloads.push(joined);
      }
    }
  }
  if (jsonPayloads.length === 0 && metaText.trim()) {
    jsonPayloads.push(metaText.trim());
  }

  let inlineIdx = 0;
  for (const raw of jsonPayloads) {
    let parsed: {
      error?: { code?: number; message?: string; status?: string };
      promptFeedback?: { blockReason?: string };
      candidates?: Array<{
        finishReason?: string;
        content?: {
          parts?: Array<{
            thought?: boolean;
            text?: string;
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      }>;
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    if (parsed.error) {
      summary.error = parsed.error;
    }
    if (parsed.promptFeedback?.blockReason) {
      summary.blockReason = parsed.promptFeedback.blockReason;
    }
    const cand = parsed.candidates?.[0];
    if (cand?.finishReason) {
      summary.finishReason = cand.finishReason;
    }
    const parts = cand?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (
          part.inlineData &&
          typeof part.inlineData === "object" &&
          typeof part.inlineData.data === "string"
        ) {
          const mime =
            typeof part.inlineData.mimeType === "string" &&
            part.inlineData.mimeType
              ? part.inlineData.mimeType
              : "image/jpeg";
          summary.mimeTypesByInlineIndex.push(mime);
          if (!part.thought && summary.nonThoughtInlineIndex === null) {
            summary.nonThoughtInlineIndex = inlineIdx;
          }
          inlineIdx++;
        } else if (
          !part.thought &&
          typeof part.text === "string" &&
          part.text.trim()
        ) {
          summary.textHints.push(part.text.trim());
        }
      }
    }
  }

  return summary;
}

/**
 * Counts exact decoded byte length of clean ASCII Base64 chunks.
 */
export function computeBase64DecodedLength(chunks: readonly Uint8Array[]): {
  base64Length: number;
  decodedBytes: number;
} {
  let total = 0;
  for (const c of chunks) {
    total += c.byteLength;
  }
  if (total < 4) {
    return { base64Length: total, decodedBytes: 0 };
  }

  // Inspect last up to 2 bytes for '=' padding
  let pad = 0;
  let checked = 0;
  for (let ci = chunks.length - 1; ci >= 0 && checked < 2; ci--) {
    const c = chunks[ci];
    for (let bi = c.byteLength - 1; bi >= 0 && checked < 2; bi--) {
      if (c[bi] === EQUALS) {
        pad++;
      } else {
        checked = 2;
        break;
      }
      checked++;
    }
  }

  const quartets = Math.floor(total / 4);
  const decodedBytes = Math.max(0, quartets * 3 - pad);
  return { base64Length: total, decodedBytes };
}

/**
 * Decodes an exact inclusive byte range [startByte, endByteInclusive] from
 * a list of clean Base64 Uint8Array chunks without decoding the rest of the image.
 */
export function decodeBase64Range(
  chunks: readonly Uint8Array[],
  startByte: number,
  endByteInclusive: number,
): Uint8Array {
  const { base64Length, decodedBytes } = computeBase64DecodedLength(chunks);
  if (
    decodedBytes === 0 ||
    startByte < 0 ||
    endByteInclusive < startByte ||
    startByte >= decodedBytes
  ) {
    return new Uint8Array(0);
  }

  const clampedEnd = Math.min(endByteInclusive, decodedBytes - 1);
  const outLen = clampedEnd - startByte + 1;

  const qStart = Math.floor(startByte / 3);
  const qEnd = Math.floor(clampedEnd / 3);
  const b64Start = qStart * 4;
  const b64End = Math.min(base64Length, (qEnd + 1) * 4);
  const sliceLen = b64End - b64Start;

  // Gather only the required Base64 slice into a contiguous view
  const b64Slice = new Uint8Array(sliceLen);
  let cursor = 0;
  let written = 0;
  for (const chunk of chunks) {
    const chunkEnd = cursor + chunk.byteLength;
    if (chunkEnd > b64Start && cursor < b64End) {
      const from = Math.max(0, b64Start - cursor);
      const to = Math.min(chunk.byteLength, b64End - cursor);
      b64Slice.set(chunk.subarray(from, to), written);
      written += to - from;
      if (written >= sliceLen) break;
    }
    cursor = chunkEnd;
  }

  const leadSkip = startByte - qStart * 3;
  const out = new Uint8Array(outLen);
  let o = 0;
  let decodedOffset = 0;

  for (let i = 0; i + 3 < written && o < outLen; i += 4) {
    const a = B64_LUT[b64Slice[i]];
    const b = B64_LUT[b64Slice[i + 1]];
    const c = B64_LUT[b64Slice[i + 2]];
    const d = B64_LUT[b64Slice[i + 3]];
    if (a < 0 || b < 0) break;

    const byte0 = (a << 2) | (b >> 4);
    if (decodedOffset >= leadSkip && o < outLen) {
      out[o++] = byte0;
    }
    decodedOffset++;

    if (c < 0) break;
    const byte1 = ((b & 15) << 4) | (c >> 2);
    if (decodedOffset >= leadSkip && o < outLen) {
      out[o++] = byte1;
    }
    decodedOffset++;

    if (d < 0) break;
    const byte2 = ((c & 3) << 6) | d;
    if (decodedOffset >= leadSkip && o < outLen) {
      out[o++] = byte2;
    }
    decodedOffset++;
  }

  return o === outLen ? out : out.subarray(0, o);
}

export function decodeBase64Chunks(chunks: readonly Uint8Array[]): Uint8Array {
  const { decodedBytes } = computeBase64DecodedLength(chunks);
  if (decodedBytes === 0) return new Uint8Array(0);
  return decodeBase64Range(chunks, 0, decodedBytes - 1);
}

/**
 * Streaming parser that extracts `inlineData.data` Base64 chunks while discarding
 * multi-MB `thoughtSignature` strings at native indexOf() speed.
 */
export class GeminiStreamExtractor {
  private state: ExtractorState = "OUTSIDE_STRING";
  private normalEscaped = false;
  private skipEscaped = false;
  private captureEscaped = false;
  private keyBuf = new Uint8Array(MAX_KEY_BYTES);
  private keyLen = 0;
  private keyOverflow = false;
  private lastKey = "";
  private expectValueForKey: string | null = null;
  private inInlineData = false;
  private inlineDataDepth = 0;

  private readonly metaChunks: Uint8Array[] = [];
  private metaByteCount = 0;
  private readonly capturedImages: Uint8Array[][] = [];
  private currentImageChunks: Uint8Array[] | null = null;

  private readonly decoder = new TextDecoder();

  private pushMetaByte(b: number): void {
    if (this.metaByteCount >= MAX_META_BYTES) return;
    this.metaChunks.push(new Uint8Array([b]));
    this.metaByteCount++;
  }

  private pushMetaSlice(chunk: Uint8Array, start: number, end: number): void {
    if (end <= start || this.metaByteCount >= MAX_META_BYTES) return;
    const allowed = Math.min(end - start, MAX_META_BYTES - this.metaByteCount);
    this.metaChunks.push(chunk.slice(start, start + allowed));
    this.metaByteCount += allowed;
  }

  feed(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;

    let pos = 0;
    const len = chunk.byteLength;

    while (pos < len) {
      if (this.state === "CAPTURE_DATA") {
        const bsIdx = chunk.indexOf(BACKSLASH, pos);
        const qIdx = chunk.indexOf(QUOTE, pos);

        // Fast path (99.99% of Gemini responses): no backslash escapes inside Base64 chunk
        if (
          !this.captureEscaped &&
          (bsIdx === -1 || (qIdx !== -1 && qIdx < bsIdx))
        ) {
          if (qIdx === -1) {
            const slice = pos === 0 ? chunk : chunk.slice(pos);
            if (slice.byteLength > 0) {
              this.currentImageChunks?.push(slice);
            }
            pos = len;
          } else {
            if (qIdx > pos) {
              this.currentImageChunks?.push(chunk.slice(pos, qIdx));
            }
            this.pushMetaByte(QUOTE);
            this.currentImageChunks = null;
            this.state = "OUTSIDE_STRING";
            pos = qIdx + 1;
          }
          continue;
        }

        // Slow path: handle RFC 8259 JSON-escaped characters (e.g. `\/` in Base64)
        const unescaped = new Uint8Array(len - pos);
        let outLen = 0;
        let closedString = false;
        while (pos < len) {
          const b = chunk[pos++];
          if (this.captureEscaped) {
            this.captureEscaped = false;
            if (b === SLASH || b === BACKSLASH || b === QUOTE) {
              unescaped[outLen++] = b;
            }
            continue;
          }
          if (b === BACKSLASH) {
            this.captureEscaped = true;
            continue;
          }
          if (b === QUOTE) {
            closedString = true;
            break;
          }
          unescaped[outLen++] = b;
        }
        if (outLen > 0) {
          this.currentImageChunks?.push(unescaped.slice(0, outLen));
        }
        if (closedString) {
          this.pushMetaByte(QUOTE);
          this.currentImageChunks = null;
          this.captureEscaped = false;
          this.state = "OUTSIDE_STRING";
        }
        continue;
      }

      if (this.state === "SKIP_SIGNATURE") {
        const res = findUnescapedQuote(chunk, pos, this.skipEscaped);
        if (res.quoteIdx === -1) {
          this.skipEscaped = res.trailingEscaped;
          pos = len;
        } else {
          this.skipEscaped = false;
          this.pushMetaByte(QUOTE);
          this.state = "OUTSIDE_STRING";
          pos = res.quoteIdx + 1;
        }
        continue;
      }

      // NORMAL scanning: only ~500-2000 bytes across the entire response
      const normalStart = pos;
      let transitioned = false;

      while (pos < len) {
        const b = chunk[pos];

        if (this.state === "IN_NORMAL_STRING") {
          pos++;
          if (this.normalEscaped) {
            this.normalEscaped = false;
            continue;
          }
          if (b === BACKSLASH) {
            this.normalEscaped = true;
            continue;
          }
          if (b === QUOTE) {
            this.lastKey = this.keyOverflow
              ? ""
              : this.decoder.decode(this.keyBuf.subarray(0, this.keyLen));
            this.keyLen = 0;
            this.keyOverflow = false;
            this.state = "OUTSIDE_STRING";
            continue;
          }
          if (!this.keyOverflow) {
            if (this.keyLen < MAX_KEY_BYTES) {
              this.keyBuf[this.keyLen++] = b;
            } else {
              this.keyOverflow = true;
            }
          }
          continue;
        }

        // OUTSIDE_STRING
        if (b === QUOTE) {
          if (this.expectValueForKey === "data" && this.inInlineData) {
            this.pushMetaSlice(chunk, normalStart, pos + 1);
            const bucket: Uint8Array[] = [];
            this.capturedImages.push(bucket);
            this.currentImageChunks = bucket;
            this.captureEscaped = false;
            this.expectValueForKey = null;
            this.lastKey = "";
            this.state = "CAPTURE_DATA";
            pos++;
            transitioned = true;
            break;
          }
          if (this.expectValueForKey === "thoughtSignature") {
            this.pushMetaSlice(chunk, normalStart, pos + 1);
            this.expectValueForKey = null;
            this.lastKey = "";
            this.skipEscaped = false;
            this.state = "SKIP_SIGNATURE";
            pos++;
            transitioned = true;
            break;
          }

          this.expectValueForKey = null;
          this.keyLen = 0;
          this.keyOverflow = false;
          this.normalEscaped = false;
          this.state = "IN_NORMAL_STRING";
          pos++;
          continue;
        }

        if (b === COLON) {
          if (
            this.lastKey === "data" ||
            this.lastKey === "thoughtSignature" ||
            this.lastKey === "inlineData"
          ) {
            this.expectValueForKey = this.lastKey;
          } else {
            this.expectValueForKey = null;
          }
          pos++;
          continue;
        }

        if (isWhitespace(b)) {
          pos++;
          continue;
        }

        if (b === LBRACE) {
          if (this.expectValueForKey === "inlineData") {
            this.inInlineData = true;
            this.inlineDataDepth = 1;
          } else if (this.inInlineData) {
            this.inlineDataDepth++;
          }
          this.expectValueForKey = null;
          this.lastKey = "";
          pos++;
          continue;
        }

        if (b === RBRACE) {
          if (this.inInlineData) {
            this.inlineDataDepth--;
            if (this.inlineDataDepth <= 0) {
              this.inInlineData = false;
              this.inlineDataDepth = 0;
            }
          }
          this.expectValueForKey = null;
          this.lastKey = "";
          pos++;
          continue;
        }

        this.expectValueForKey = null;
        this.lastKey = "";
        pos++;
      }

      if (!transitioned) {
        this.pushMetaSlice(chunk, normalStart, len);
      }
    }
  }

  finish(): ExtractedGeminiImage {
    const metaBuf = new Uint8Array(this.metaByteCount);
    let offset = 0;
    for (const c of this.metaChunks) {
      metaBuf.set(c, offset);
      offset += c.byteLength;
    }
    const metaText = this.decoder.decode(metaBuf);
    const meta = parseMetaSummary(metaText);

    // Choose the non-thought inlineData image if present; otherwise fallback to last non-empty capture
    let chosenIdx = -1;
    if (
      meta.nonThoughtInlineIndex !== null &&
      meta.nonThoughtInlineIndex < this.capturedImages.length &&
      this.capturedImages[meta.nonThoughtInlineIndex].length > 0
    ) {
      chosenIdx = meta.nonThoughtInlineIndex;
    } else {
      for (let i = this.capturedImages.length - 1; i >= 0; i--) {
        if (this.capturedImages[i].length > 0) {
          chosenIdx = i;
          break;
        }
      }
    }

    const base64Chunks = chosenIdx >= 0 ? this.capturedImages[chosenIdx] : [];
    const { base64Length, decodedBytes } =
      computeBase64DecodedLength(base64Chunks);
    const mimeType =
      (chosenIdx >= 0 ? meta.mimeTypesByInlineIndex[chosenIdx] : undefined) ||
      "image/jpeg";

    return {
      mimeType,
      base64Chunks,
      base64Length,
      decodedBytes,
      finishReason: meta.finishReason,
      blockReason: meta.blockReason,
      textHints: meta.textHints,
      error: meta.error,
    };
  }
}

/**
 * Streaming zero-copy passthrough stripper for legacy inline SSE/JSON responses.
 * Replaces `"thoughtSignature":"<multi-MB>"` with `"thoughtSignature":""` on the fly
 * while passing all other bytes (including image Base64) directly to `emit`.
 */
export class ThoughtSignatureStripper {
  private state: "OUTSIDE_STRING" | "IN_STRING" | "SKIP_VALUE" = "OUTSIDE_STRING";
  private escaped = false;
  private keyBuf = new Uint8Array(MAX_KEY_BYTES);
  private keyLen = 0;
  private keyOverflow = false;
  private lastKey = "";
  private expectSignatureValue = false;
  private readonly decoder = new TextDecoder();

  process(chunk: Uint8Array, emit: (slice: Uint8Array) => void): void {
    if (chunk.byteLength === 0) return;

    let pos = 0;
    const len = chunk.byteLength;

    while (pos < len) {
      if (this.state === "SKIP_VALUE") {
        const res = findUnescapedQuote(chunk, pos, this.escaped);
        if (res.quoteIdx === -1) {
          this.escaped = res.trailingEscaped;
          pos = len;
        } else {
          this.escaped = false;
          emit(chunk.subarray(res.quoteIdx, res.quoteIdx + 1));
          this.state = "OUTSIDE_STRING";
          pos = res.quoteIdx + 1;
        }
        continue;
      }

      if (this.state === "IN_STRING") {
        // Fast-path when inside a long non-key string (like image Base64!)
        if (this.keyOverflow) {
          const res = findUnescapedQuote(chunk, pos, this.escaped);
          if (res.quoteIdx === -1) {
            this.escaped = res.trailingEscaped;
            emit(pos === 0 ? chunk : chunk.subarray(pos));
            pos = len;
          } else {
            this.escaped = false;
            emit(chunk.subarray(pos, res.quoteIdx + 1));
            this.lastKey = "";
            this.keyLen = 0;
            this.keyOverflow = false;
            this.state = "OUTSIDE_STRING";
            pos = res.quoteIdx + 1;
          }
          continue;
        }

        const start = pos;
        while (pos < len) {
          const b = chunk[pos++];
          if (this.escaped) {
            this.escaped = false;
            continue;
          }
          if (b === BACKSLASH) {
            this.escaped = true;
            continue;
          }
          if (b === QUOTE) {
            this.lastKey = this.decoder.decode(
              this.keyBuf.subarray(0, this.keyLen),
            );
            this.keyLen = 0;
            this.keyOverflow = false;
            this.state = "OUTSIDE_STRING";
            break;
          }
          if (this.keyLen < MAX_KEY_BYTES) {
            this.keyBuf[this.keyLen++] = b;
          } else {
            this.keyOverflow = true;
            break;
          }
        }
        emit(chunk.subarray(start, pos));
        continue;
      }

      // OUTSIDE_STRING
      const start = pos;
      let switchedToSkip = false;
      while (pos < len) {
        const b = chunk[pos];
        if (b === QUOTE) {
          if (this.expectSignatureValue) {
            this.expectSignatureValue = false;
            this.lastKey = "";
            this.escaped = false;
            this.state = "SKIP_VALUE";
            emit(chunk.subarray(start, pos + 1));
            pos++;
            switchedToSkip = true;
            break;
          }
          this.expectSignatureValue = false;
          this.keyLen = 0;
          this.keyOverflow = false;
          this.escaped = false;
          this.state = "IN_STRING";
          pos++;
          emit(chunk.subarray(start, pos));
          switchedToSkip = true;
          break;
        }
        if (b === COLON) {
          this.expectSignatureValue = this.lastKey === "thoughtSignature";
          pos++;
          continue;
        }
        if (isWhitespace(b)) {
          pos++;
          continue;
        }
        this.expectSignatureValue = false;
        this.lastKey = "";
        pos++;
      }
      if (!switchedToSkip && pos > start) {
        emit(chunk.subarray(start, pos));
      }
    }
  }
}
