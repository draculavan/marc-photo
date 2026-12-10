import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeBase64Chunks,
  GeminiStreamExtractor,
} from "../../worker/stream-extract.ts";
import { createRenderSseResponse } from "../../worker/sse-stream.ts";

// Mock cloudflare:workers so GeminiProxyDO can be instantiated directly in Vitest
vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject<Env = unknown> {
    ctx: DurableObjectState;
    env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const enc = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function parseSseEvents(raw: string): Array<{ event: string; data: string }> {
  const out: Array<{ event: string; data: string }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      out.push({ event, data: dataLines.join("\n") });
    }
  }
  return out;
}

describe("Challenger review regressions — stream-extract.ts", () => {
  it("parses plain JSON error payloads even when message contains 'data:'", () => {
    const raw = enc.encode(
      JSON.stringify({
        error: {
          code: 400,
          message: "Invalid data: payload exceeds limit",
          status: "INVALID_ARGUMENT",
        },
      }),
    );
    const extractor = new GeminiStreamExtractor();
    extractor.feed(raw);
    const res = extractor.finish();

    expect(res.error).toEqual({
      code: 400,
      message: "Invalid data: payload exceeds limit",
      status: "INVALID_ARGUMENT",
    });
  });

  it("handles RFC 8259 JSON-escaped forward slashes (\\/) inside inlineData.data Base64", () => {
    // Craft bytes whose Base64 encoding definitely contains '/'
    const raw = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x3f, 0xff, 0xd9]);
    const b64 = toBase64(raw);
    expect(b64).toContain("/");
    const escapedB64 = b64.replace(/\//g, "\\/");

    const sse = enc.encode(
      `data: {"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/jpeg","data":"${escapedB64}"}}]},"finishReason":"STOP"}]}\r\n\r\n`,
    );
    const extractor = new GeminiStreamExtractor();
    // Split right across the backslash-slash boundary
    for (let i = 0; i < sse.length; i += 3) {
      extractor.feed(sse.subarray(i, Math.min(sse.length, i + 3)));
    }
    const res = extractor.finish();
    expect(res.decodedBytes).toBe(raw.length);
    expect(decodeBase64Chunks(res.base64Chunks)).toEqual(raw);
  });

  it("preserves mimeType and finishReason even when >32 KB of thought text precedes inlineData", () => {
    const imgBytes = enc.encode("PNG_AFTER_LONG_THOUGHT_0123456789");
    const longThought = "thinking ".repeat(5000); // ~45 KB > 32 KB
    const sse = enc.encode(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: longThought },
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: toBase64(imgBytes),
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      })}\r\n\r\n`,
    );

    const extractor = new GeminiStreamExtractor();
    extractor.feed(sse);
    const res = extractor.finish();
    expect(res.mimeType).toBe("image/png");
    expect(res.finishReason).toBe("STOP");
    expect(decodeBase64Chunks(res.base64Chunks)).toEqual(imgBytes);
  });
});

describe("Challenger review regressions — sse-stream.ts heartbeats & stall fallback", () => {
  it("continues emitting progress heartbeats DURING a body-wait pause after 200 headers in binary_result mode", async () => {
    const fakeImg = enc.encode("IMAGE_AFTER_SLOW_BODY");
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/jpeg", data: toBase64(fakeImg) } }],
          },
          finishReason: "STOP",
        },
      ],
    });

    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });

    // Returns 200 SSE headers immediately, then blocks until test verifies live heartbeat arrived!
    const slowBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bodyGate;
        controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
        controller.close();
      },
    });

    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      tier: "2K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      delivery: "binary_result",
      fetcher: async () =>
        new Response(slowBody, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      onStoreBinaryResult: async (p) => ({
        resultId: "res-slow-body",
        mimeType: p.mimeType,
        bytes: p.decodedBytes,
        optimized: false,
      }),
    });

    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let acc = "";
    let progressCountBeforeBody = 0;

    // Wait up to 2.5s for a heartbeat WHILE upstream body is still blocked
    while (progressCountBeforeBody < 3) {
      const { done, value } = await reader.read();
      if (done) break;
      acc += dec.decode(value, { stream: true });
      progressCountBeforeBody = parseSseEvents(acc).filter(
        (e) => e.event === "progress",
      ).length;
    }

    // Must have received connecting + streaming + at least 1 live heartbeat BEFORE body was released!
    expect(progressCountBeforeBody).toBeGreaterThanOrEqual(3);
    releaseBody();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      acc += dec.decode(value, { stream: true });
    }
    const events = parseSseEvents(acc);
    expect(events.some((e) => e.event === "image_ready")).toBe(true);
  });

  it("falls back to fallbackModel when primary returns 200 SSE headers and then stalls mid-stream", async () => {
    const fallbackBytes = enc.encode("FALLBACK_AFTER_STALL_OK");
    const fallbackEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              { inlineData: { mimeType: "image/jpeg", data: toBase64(fallbackBytes) } },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });

    const calledUrls: string[] = [];
    const fakeFetcher: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      if (calledUrls.length === 1) {
        // Primary sends 200 headers immediately, then stalls without sending image
        const stalled = new ReadableStream<Uint8Array>({
          start() {
            // intentionally never enqueues or closes
          },
        });
        return new Response(stalled, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${fallbackEvent}\r\n\r\n`));
          controller.close();
        },
      });
      return new Response(okStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      fallbackModel: "gemini-nano-banana-2.1",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      delivery: "binary_result",
      fetcher: fakeFetcher,
      onStoreBinaryResult: async (p) => ({
        inlineBase64: toBase64(decodeBase64Chunks(p.base64Chunks)),
        mimeType: p.mimeType,
        bytes: p.decodedBytes,
        optimized: true,
      }),
      timeouts: {
        primaryHeadersMs: 500,
        fallbackHeadersMs: 500,
        streamIdleMs: 60,
      },
    });

    const raw = await res.text();
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[0]).toContain("gemini-nano-banana-3");
    expect(calledUrls[1]).toContain("gemini-nano-banana-2.1");

    const events = parseSseEvents(raw);
    const inlineEvt = events.find((e) => e.event === "image_inline");
    expect(inlineEvt).toBeDefined();
    expect(JSON.parse(inlineEvt!.data)).toMatchObject({
      ok: true,
      model: "gemini-nano-banana-2.1",
      fallbackFrom: "gemini-nano-banana-3",
      fallbackReason: "TIMEOUT",
    });
  });
});

describe("Challenger review regressions — proxy-do.ts cold SQLite L2 Range reads", () => {
  function createMockSqlStorage() {
    const assetMeta = new Map<string, Record<string, unknown>>();
    const assetChunks = new Map<string, Map<number, string>>();
    const resultMeta = new Map<string, Record<string, unknown>>();
    const resultChunks = new Map<string, Map<number, ArrayBuffer>>();
    const stats = { resultChunkSelects: 0, resultMetaSelects: 0, resultMetaUpdates: 0 };

    const sql = {
      exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
        const q = query.trim().replace(/\s+/g, " ");
        let rows: T[] = [];

        if (q.startsWith("CREATE TABLE")) {
          rows = [];
        } else if (q.startsWith("INSERT OR REPLACE INTO result_meta")) {
          const [id, kind, mime_type, total_bytes, b64_len, expires_at] = bindings;
          resultMeta.set(String(id), {
            id,
            kind,
            mime_type,
            total_bytes,
            b64_len,
            expires_at,
          });
        } else if (q.startsWith("INSERT OR REPLACE INTO result_chunks")) {
          const [id, idx, data] = bindings;
          let map = resultChunks.get(String(id));
          if (!map) {
            map = new Map();
            resultChunks.set(String(id), map);
          }
          map.set(Number(idx), data as ArrayBuffer);
        } else if (q.startsWith("SELECT kind, mime_type, total_bytes, b64_len, expires_at FROM result_meta")) {
          stats.resultMetaSelects++;
          const row = resultMeta.get(String(bindings[0]));
          rows = row ? ([row] as T[]) : [];
        } else if (q.startsWith("UPDATE result_meta SET expires_at")) {
          stats.resultMetaUpdates++;
          const row = resultMeta.get(String(bindings[1]));
          if (row) row.expires_at = bindings[0];
        } else if (q.startsWith("SELECT idx, data FROM result_chunks WHERE id = ? AND idx BETWEEN")) {
          stats.resultChunkSelects++;
          const [id, firstIdx, lastIdx] = bindings;
          const map = resultChunks.get(String(id));
          if (map) {
            const matched: Array<{ idx: number; data: ArrayBuffer }> = [];
            for (const [idx, data] of map.entries()) {
              if (idx >= Number(firstIdx) && idx <= Number(lastIdx)) {
                matched.push({ idx, data });
              }
            }
            matched.sort((a, b) => a.idx - b.idx);
            rows = matched as T[];
          }
        } else if (q.startsWith("SELECT data FROM result_chunks WHERE id = ? ORDER BY idx ASC")) {
          stats.resultChunkSelects++;
          const map = resultChunks.get(String(bindings[0]));
          if (map) {
            const matched = Array.from(map.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, data]) => ({ data }));
            rows = matched as T[];
          }
        } else if (q.startsWith("DELETE FROM result_chunks WHERE id = ?")) {
          resultChunks.delete(String(bindings[0]));
        } else if (q.startsWith("DELETE FROM result_meta WHERE id = ?")) {
          resultMeta.delete(String(bindings[0]));
        } else if (q.startsWith("INSERT OR REPLACE INTO asset_meta")) {
          const [id, mime_type, b64_len, expires_at] = bindings;
          assetMeta.set(String(id), { id, mime_type, b64_len, expires_at });
        } else if (q.startsWith("INSERT OR REPLACE INTO asset_chunks")) {
          const [id, idx, data] = bindings;
          let map = assetChunks.get(String(id));
          if (!map) {
            map = new Map();
            assetChunks.set(String(id), map);
          }
          map.set(Number(idx), String(data));
        }

        return {
          toArray: () => rows,
        };
      },
    };

    return { sql: sql as unknown as SqlStorage, resultChunks, stats };
  }

  it("serves cold DO SQLite L2 Range 206 across 512KB chunk boundaries in a single chunk query, and returns 404 if chunk rows are missing", async () => {
    const { GeminiProxyDO } = await import("../../worker/proxy-do.ts");
    const mock = createMockSqlStorage();
    const ctx = {
      storage: { sql: mock.sql },
    } as unknown as DurableObjectState;
    const env = {
      GEMINI_API_KEY: "test-key",
    } as never;

    const proxy = new GeminiProxyDO(ctx, env) as unknown as {
      storeBinaryResult: (p: {
        mimeType: string;
        base64Chunks: Uint8Array[];
        base64Length: number;
        decodedBytes: number;
        tier: "1K" | "2K" | "4K";
      }) => Promise<{ resultId?: string; bytes: number }>;
      resultCache: Map<string, unknown>;
      fetch: (req: Request) => Promise<Response>;
    };

    // Create 1.1 MB deterministic binary payload (spans 3 x 512 KB Base64 SQLite rows)
    const raw = new Uint8Array(1_100_000);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 41 + 7) & 0xff;
    }
    const b64Bytes = enc.encode(toBase64(raw));

    const stored = await proxy.storeBinaryResult({
      mimeType: "image/jpeg",
      base64Chunks: [b64Bytes],
      base64Length: b64Bytes.byteLength,
      decodedBytes: raw.byteLength,
      tier: "2K",
    });
    expect(stored.resultId).toBeTruthy();

    // Simulate cold DO isolate eviction: wipe RAM L1 cache completely
    proxy.resultCache.clear();
    mock.stats.resultChunkSelects = 0;
    mock.stats.resultMetaSelects = 0;

    // Request a Range that crosses SQLite 512 KB chunk boundary
    const start = 390_000;
    const end = 890_000;
    const rangeRes = await proxy.fetch(
      new Request(`https://gemini-proxy.internal/result/${stored.resultId}`, {
        method: "GET",
        headers: { Range: `bytes=${start}-${end}` },
      }),
    );

    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Range")).toBe(
      `bytes ${start}-${end}/${raw.byteLength}`,
    );
    const body = new Uint8Array(await rangeRes.arrayBuffer());
    expect(body).toEqual(raw.subarray(start, end + 1));

    // Must NOT do double SQLite meta+chunk reads per Range request!
    expect(mock.stats.resultChunkSelects).toBe(1);
    expect(mock.stats.resultMetaSelects).toBe(1);

    // Simulate missing/corrupted chunk row -> MUST return 404, NOT truncated 206!
    mock.resultChunks.get(stored.resultId!)?.delete(1);
    const corruptedRes = await proxy.fetch(
      new Request(`https://gemini-proxy.internal/result/${stored.resultId}`, {
        method: "GET",
        headers: { Range: `bytes=${start}-${end}` },
      }),
    );
    expect(corruptedRes.status).toBe(404);
  });
});

describe("Challenger review regressions — src/api/client.ts", () => {
  const originalFetch = globalThis.fetch;
  const originalXhr = globalThis.XMLHttpRequest;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.XMLHttpRequest = originalXhr;
  });

  it("ensureUploadedAsset does not kill shared upload when one caller aborts, and aborts caller immediately when waiting on preload", async () => {
    const client = await import("../../src/api/client.ts");

    const xhrs: FakeXhr[] = [];
    class FakeXhr {
      upload = {
        onprogress: null as ((ev: ProgressEvent) => void) | null,
        onload: null as (() => void) | null,
      };
      onprogress: (() => void) | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 200;
      responseText = "";
      aborted = false;
      open() {}
      setRequestHeader() {}
      send() {
        xhrs.push(this);
      }
      abort() {
        this.aborted = true;
        this.onabort?.();
      }
      complete(assetId: string) {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 50,
          total: 100,
        } as ProgressEvent);
        this.upload.onload?.();
        this.status = 200;
        this.responseText = JSON.stringify({
          ok: true,
          assetId,
          mimeType: "image/jpeg",
          bytes: 100,
        });
        this.onload?.();
      }
    }

    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let caller2ProgressSaw50 = false;

    const p1 = client.ensureUploadedAsset("SHARED_ASSET_DATA_1", "image/jpeg", {
      signal: ac1.signal,
    });
    const p2 = client.ensureUploadedAsset("SHARED_ASSET_DATA_1", "image/jpeg", {
      signal: ac2.signal,
      onUploadProgress: (loaded, _total, done) => {
        if (loaded === 50 && !done) caller2ProgressSaw50 = true;
      },
    });

    expect(xhrs).toHaveLength(1);
    // Caller 1 aborts — Caller 2 must NOT be killed!
    ac1.abort();
    await expect(p1).rejects.toThrow();
    expect(xhrs[0].aborted).toBe(false);

    xhrs[0].complete("asset-shared-ok");
    await expect(p2).resolves.toBe("asset-shared-ok");
    expect(caller2ProgressSaw50).toBe(true);

    // Reverse case: background preload (no signal) is in-flight, caller attaches with signal and aborts
    const ac3 = new AbortController();
    client.preloadUploadedAsset("SHARED_ASSET_DATA_2", "image/jpeg");
    const p3 = client.ensureUploadedAsset("SHARED_ASSET_DATA_2", "image/jpeg", {
      signal: ac3.signal,
    });
    ac3.abort();
    await expect(p3).rejects.toThrow();
  });

  it("fetchBinaryResultBlob retries truncated single-shot 200 downloads and aborts sibling Range workers on failure", async () => {
    const client = await import("../../src/api/client.ts");
    // Ensure fetch path is used cleanly (renderDirectorStream calls fetch for GET /result/:id)
    globalThis.XMLHttpRequest = undefined as unknown as typeof XMLHttpRequest;

    // Case 1: single-shot 200 truncated body (10 bytes instead of 100 bytes) must retry
    let resultGetCount = 0;
    const expected100 = new Uint8Array(100).fill(0xab);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/director/render")) {
        const sse =
          `event: image_ready\ndata: ${JSON.stringify({
            ok: true,
            resultId: "res-trunc-100",
            mimeType: "image/jpeg",
            bytes: 100,
            elapsedMs: 100,
            attempt: 1,
            model: "gemini-nano-banana-3",
          })}\n\n` +
          `event: done\ndata: ${JSON.stringify({ ok: true, elapsedMs: 100, bytesReceived: 100, attempt: 1, model: "gemini-nano-banana-3" })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/api/director/result/res-trunc-100")) {
        resultGetCount++;
        const slice = resultGetCount === 1 ? expected100.subarray(0, 10) : expected100;
        return new Response(slice, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      throw new Error(`Unexpected url: ${url}`);
    }) as typeof fetch;

    const renderRes = await client.renderDirectorStream({
      compiledPrompt: "test",
      aspectRatio: "2:3",
      tier: "1K",
      image1Base64: "AAAA",
      image1MimeType: "image/jpeg",
    });
    expect(resultGetCount).toBe(2);
    expect(renderRes.blob.size).toBe(100);

    // Case 2: parallel Range workers abort siblings immediately when one chunk hits 404
    const siblingSignals: AbortSignal[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/director/render")) {
        const sse =
          `event: image_ready\ndata: ${JSON.stringify({
            ok: true,
            resultId: "res-404-range",
            mimeType: "image/jpeg",
            bytes: 1_800_000,
            elapsedMs: 100,
            attempt: 1,
            model: "gemini-nano-banana-3",
          })}\n\n` +
          `event: done\ndata: ${JSON.stringify({ ok: true, elapsedMs: 100, bytesReceived: 1_800_000, attempt: 1, model: "gemini-nano-banana-3" })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/api/director/result/res-404-range")) {
        const range = new Headers(init?.headers).get("Range") || "";
        if (range.startsWith("bytes=0-")) {
          return new Response(JSON.stringify({ ok: false, error: "RESULT_NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (init?.signal) siblingSignals.push(init.signal);
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      throw new Error(`Unexpected url: ${url}`);
    }) as typeof fetch;

    await expect(
      client.renderDirectorStream({
        compiledPrompt: "test",
        aspectRatio: "2:3",
        tier: "2K",
        image1Base64: "AAAA",
        image1MimeType: "image/jpeg",
      }),
    ).rejects.toThrow();

    expect(siblingSignals.length).toBeGreaterThan(0);
    expect(siblingSignals.every((s) => s.aborted)).toBe(true);
  });

  it("renderDirectorStream transparently falls back to inline Base64 when DO returns 404 ASSET_NOT_FOUND", async () => {
    const client = await import("../../src/api/client.ts");
    globalThis.XMLHttpRequest = undefined as unknown as typeof XMLHttpRequest;

    const sentBodies: Array<Record<string, unknown>> = [];
    const tinyJpegB64 = toBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("data:")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentBodies.push(body);
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ ok: false, error: "ASSET_NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const sse =
        `event: image_inline\ndata: ${JSON.stringify({
          ok: true,
          mimeType: "image/jpeg",
          base64: tinyJpegB64,
          bytes: 4,
          elapsedMs: 50,
          attempt: 1,
          model: "gemini-nano-banana-3",
          optimized: true,
        })}\n\n` +
        `event: done\ndata: ${JSON.stringify({ ok: true, elapsedMs: 50, bytesReceived: 4, attempt: 1, model: "gemini-nano-banana-3" })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    const res = await client.renderDirectorStream({
      compiledPrompt: "test",
      aspectRatio: "2:3",
      tier: "1K",
      image1AssetId: "expired-asset-id",
      image1Base64: "FALLBACK_INLINE_B64",
      image1MimeType: "image/jpeg",
    });

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0].image1AssetId).toBe("expired-asset-id");
    expect(sentBodies[0].image1Base64).toBeUndefined();
    expect(sentBodies[1].image1AssetId).toBeUndefined();
    expect(sentBodies[1].image1Base64).toBe("FALLBACK_INLINE_B64");
    expect(res.blob.size).toBe(4);
  });

  it("XHR idle timeout rejects with retryable CLIENT_IDLE_TIMEOUT RenderError rather than AbortError", async () => {
    vi.useFakeTimers();
    try {
      const client = await import("../../src/api/client.ts");

      class HangingXhr {
        upload = { onprogress: null, onload: null };
        onprogress: (() => void) | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        responseType = "";
        status = 0;
        responseText = "";
        open() {}
        setRequestHeader() {}
        getAllResponseHeaders() {
          return "";
        }
        getResponseHeader() {
          return null;
        }
        send() {
          // intentionally hangs forever
        }
        abort() {
          // Real browsers fire onabort synchronously when abort() is called
          this.onabort?.();
        }
      }

      globalThis.XMLHttpRequest = HangingXhr as unknown as typeof XMLHttpRequest;

      const promise = client.renderDirectorStream({
        compiledPrompt: "test",
        aspectRatio: "2:3",
        tier: "1K",
        image1Base64: "AAAA",
        image1MimeType: "image/jpeg",
      });
      const captured = promise.catch((err) => err);

      await vi.advanceTimersByTimeAsync(28_500);
      const err = await captured;
      expect(client.isAbortError(err)).toBe(false);
      expect(client.isRenderError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("CLIENT_IDLE_TIMEOUT");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetchBinaryResultBlob aborts sibling Range workers immediately when server responds 200 full body", async () => {
    const client = await import("../../src/api/client.ts");
    globalThis.XMLHttpRequest = undefined as unknown as typeof XMLHttpRequest;

    const fullPayload = new Uint8Array(1_200_000).fill(0x5a);
    const siblingSignals: AbortSignal[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/director/render")) {
        const sse =
          `event: image_ready\ndata: ${JSON.stringify({
            ok: true,
            resultId: "res-200-full",
            mimeType: "image/jpeg",
            bytes: fullPayload.byteLength,
            elapsedMs: 100,
            attempt: 1,
            model: "gemini-nano-banana-3",
          })}\n\n` +
          `event: done\ndata: ${JSON.stringify({ ok: true, elapsedMs: 100, bytesReceived: fullPayload.byteLength, attempt: 1, model: "gemini-nano-banana-3" })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (url.includes("/api/director/result/res-200-full")) {
        const range = new Headers(init?.headers).get("Range") || "";
        if (range.startsWith("bytes=0-")) {
          // Return full 200 body on worker 0
          return new Response(fullPayload, {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        if (init?.signal) siblingSignals.push(init.signal);
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      throw new Error(`Unexpected url: ${url}`);
    }) as typeof fetch;

    const res = await client.renderDirectorStream({
      compiledPrompt: "test",
      aspectRatio: "2:3",
      tier: "2K",
      image1Base64: "AAAA",
      image1MimeType: "image/jpeg",
    });

    expect(res.blob.size).toBe(fullPayload.byteLength);
    expect(siblingSignals.length).toBeGreaterThan(0);
    expect(siblingSignals.every((s) => s.aborted)).toBe(true);
  });

  it("ensureUploadedAsset retries once on transient NETWORK_ERROR before failing", async () => {
    const client = await import("../../src/api/client.ts");
    let attempts = 0;

    class FlakyOnceXhr {
      upload = {
        onprogress: null as ((ev: ProgressEvent) => void) | null,
        onload: null as (() => void) | null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 200;
      responseText = "";
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        attempts++;
        if (attempts === 1) {
          queueMicrotask(() => this.onerror?.());
        } else {
          queueMicrotask(() => {
            this.status = 200;
            this.responseText = JSON.stringify({
              ok: true,
              assetId: "asset-retried-ok",
              mimeType: "image/jpeg",
              bytes: 16,
            });
            this.onload?.();
          });
        }
      }
    }

    globalThis.XMLHttpRequest = FlakyOnceXhr as unknown as typeof XMLHttpRequest;
    const assetId = await client.ensureUploadedAsset("RETRY_ONCE_DATA", "image/jpeg");
    expect(attempts).toBe(2);
    expect(assetId).toBe("asset-retried-ok");
  });

  it("postSseStream fetch branch enforces idle timeout and throws CLIENT_IDLE_TIMEOUT", async () => {
    vi.useFakeTimers();
    try {
      const client = await import("../../src/api/client.ts");
      globalThis.XMLHttpRequest = undefined as unknown as typeof XMLHttpRequest;

      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }) as typeof fetch;

      const promise = client.renderDirectorStream({
        compiledPrompt: "test",
        aspectRatio: "2:3",
        tier: "1K",
        image1Base64: "AAAA",
        image1MimeType: "image/jpeg",
      });
      const captured = promise.catch((err) => err);

      await vi.advanceTimersByTimeAsync(28_500);
      const err = await captured;
      expect(client.isRenderError(err)).toBe(true);
      expect((err as { code?: string }).code).toBe("CLIENT_IDLE_TIMEOUT");
    } finally {
      vi.useRealTimers();
    }
  });
});
