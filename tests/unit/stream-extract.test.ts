import { describe, expect, it } from "vitest";
import {
  computeBase64DecodedLength,
  decodeBase64Chunks,
  decodeBase64Range,
  GeminiStreamExtractor,
  ThoughtSignatureStripper,
} from "../../worker/stream-extract.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function feedInChunks(
  raw: Uint8Array,
  chunkSize: number,
  fn: (chunk: Uint8Array) => void,
): void {
  for (let i = 0; i < raw.length; i += chunkSize) {
    fn(raw.subarray(i, Math.min(raw.length, i + chunkSize)));
  }
}

describe("stream-extract.ts — GeminiStreamExtractor & Base64 Range Decoder", () => {
  it("decodes exact byte ranges across arbitrary chunk boundaries and all mod-3 alignments", () => {
    const raw = new Uint8Array(4097);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 73 + 19) & 0xff;
    }
    const b64Bytes = enc.encode(toBase64(raw));

    // Split Base64 into awkward prime-sized chunks (13 bytes each)
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < b64Bytes.length; i += 13) {
      chunks.push(b64Bytes.subarray(i, Math.min(b64Bytes.length, i + 13)));
    }

    const stats = computeBase64DecodedLength(chunks);
    expect(stats.decodedBytes).toBe(raw.length);

    // Full decode must be bit-for-bit identical
    expect(decodeBase64Chunks(chunks)).toEqual(raw);

    // Test every alignment and boundary edge case
    const ranges: Array<[number, number]> = [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [0, 1],
      [0, 2],
      [1, 5],
      [2, 8],
      [17, 1024],
      [1025, 2050],
      [4094, 4096],
      [4096, 4096],
      [0, 4096],
    ];
    for (const [start, end] of ranges) {
      const actual = decodeBase64Range(chunks, start, end);
      expect(actual).toEqual(raw.subarray(start, end + 1));
    }

    // Out-of-bounds clamping & invalid ranges
    expect(decodeBase64Range(chunks, 4090, 9999)).toEqual(raw.subarray(4090));
    expect(decodeBase64Range(chunks, 5000, 5010)).toEqual(new Uint8Array(0));
    expect(decodeBase64Range(chunks, 10, 5)).toEqual(new Uint8Array(0));
  });

  it("extracts image bytes and discards multi-MB thoughtSignature across 1-byte, 7-byte, and 64KB chunk splits", () => {
    const fakeJpeg = new Uint8Array(2048);
    fakeJpeg[0] = 0xff;
    fakeJpeg[1] = 0xd8;
    for (let i = 2; i < fakeJpeg.length - 2; i++) {
      fakeJpeg[i] = (i * 31) & 0xff;
    }
    fakeJpeg[fakeJpeg.length - 2] = 0xff;
    fakeJpeg[fakeJpeg.length - 1] = 0xd9;

    const imgB64 = toBase64(fakeJpeg);
    const sigB64 = "SIGDATA".repeat(4000) + '\\"escaped\\"tail';
    const sseText =
      `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/jpeg","data":"${imgB64}"},"thoughtSignature":"${sigB64}"}],"role":"model"},"finishReason":"STOP"}]}\r\n\r\n`;
    const sseBytes = enc.encode(sseText);

    for (const chunkSize of [1, 7, 64, 65536]) {
      const extractor = new GeminiStreamExtractor();
      feedInChunks(sseBytes, chunkSize, (c) => extractor.feed(c));
      const res = extractor.finish();

      expect(res.mimeType).toBe("image/jpeg");
      expect(res.finishReason).toBe("STOP");
      expect(res.decodedBytes).toBe(fakeJpeg.length);
      expect(decodeBase64Chunks(res.base64Chunks)).toEqual(fakeJpeg);
    }
  });

  it("handles whitespace around colons and reversed key order (data before mimeType)", () => {
    const raw = enc.encode("hello-png-pixels-12345");
    const payload = enc.encode(
      `{\n  "candidates": [{\n    "content": {\n      "parts": [{\n        "inlineData" : {\n          "data" : "${toBase64(raw)}",\n          "mimeType" : "image/png"\n        },\n        "thoughtSignature" : "HUGE_SIGNATURE_VALUE"\n      }]\n    },\n    "finishReason": "STOP"\n  }]\n}`,
    );

    const extractor = new GeminiStreamExtractor();
    feedInChunks(payload, 11, (c) => extractor.feed(c));
    const res = extractor.finish();

    expect(res.mimeType).toBe("image/png");
    expect(res.finishReason).toBe("STOP");
    expect(decodeBase64Chunks(res.base64Chunks)).toEqual(raw);
  });

  it("ignores thought:true intermediate image and selects the final non-thought inlineData", () => {
    const thoughtBytes = enc.encode("INTERMEDIATE_THOUGHT_IMAGE");
    const finalBytes = enc.encode("FINAL_HIGH_RES_JPEG_BYTES_999");

    const payload = enc.encode(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  thought: true,
                  inlineData: {
                    mimeType: "image/jpeg",
                    data: toBase64(thoughtBytes),
                  },
                },
                {
                  inlineData: {
                    mimeType: "image/jpeg",
                    data: toBase64(finalBytes),
                  },
                  thoughtSignature: "X".repeat(50000),
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      })}\r\n\r\n`,
    );

    const extractor = new GeminiStreamExtractor();
    feedInChunks(payload, 37, (c) => extractor.feed(c));
    const res = extractor.finish();

    expect(decodeBase64Chunks(res.base64Chunks)).toEqual(finalBytes);
  });

  it("extracts SAFETY blockReason, text hints, and upstream error cleanly when no image is returned", () => {
    const blocked = enc.encode(
      `data: ${JSON.stringify({
        promptFeedback: { blockReason: "SAFETY" },
        candidates: [
          {
            finishReason: "IMAGE_SAFETY",
            content: { parts: [{ text: "Blocked for safety policy" }] },
          },
        ],
      })}\r\n\r\n`,
    );

    const extractor = new GeminiStreamExtractor();
    extractor.feed(blocked);
    const res = extractor.finish();

    expect(res.decodedBytes).toBe(0);
    expect(res.blockReason).toBe("SAFETY");
    expect(res.finishReason).toBe("IMAGE_SAFETY");
    expect(res.textHints).toEqual(["Blocked for safety policy"]);
  });

  it("ThoughtSignatureStripper removes multi-MB thoughtSignature while keeping valid JSON & full image Base64", () => {
    const imgB64 = toBase64(enc.encode("PRESERVED_IMAGE_PAYLOAD_0123456789"));
    const hugeSig = "Z".repeat(200_000);
    const rawSse = enc.encode(
      `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/jpeg","data":"${imgB64}"},"thoughtSignature":"${hugeSig}"}]},"finishReason":"STOP"}]}\r\n\r\n`,
    );

    for (const chunkSize of [1, 19, 4096]) {
      const stripper = new ThoughtSignatureStripper();
      const outParts: Uint8Array[] = [];
      feedInChunks(rawSse, chunkSize, (c) => {
        stripper.process(c, (slice) => outParts.push(slice.slice()));
      });
      const outText = dec.decode(Buffer.concat(outParts));
      expect(outText.length).toBeLessThan(400);
      expect(outText).toContain(imgB64);

      const jsonStr = outText.replace(/^data:\s*/, "").trim();
      const parsed = JSON.parse(jsonStr) as {
        candidates: Array<{
          content: {
            parts: Array<{
              inlineData: { data: string; mimeType: string };
              thoughtSignature: string;
            }>;
          };
        }>;
      };
      expect(parsed.candidates[0].content.parts[0].inlineData.data).toBe(imgB64);
      expect(parsed.candidates[0].content.parts[0].thoughtSignature).toBe("");
    }
  });
});
