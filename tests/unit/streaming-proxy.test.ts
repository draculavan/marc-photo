import { describe, expect, it } from "vitest";
import type { PlanRequest } from "../../shared/contracts.ts";
import { buildFlashPlanRequest } from "../../worker/director/prompt-compiler.ts";
import { sampleSeeds } from "../../worker/director/style-dice.ts";
import {
  createPlanSseResponse,
  createRenderSseResponse,
  wantsSseStream,
} from "../../worker/sse-stream.ts";

interface ParsedSseEvent {
  event: string;
  data: string;
}

function parseSseEvents(raw: string): ParsedSseEvent[] {
  const out: ParsedSseEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      out.push({ event, data: dataLines.join("\n") });
    }
  }
  return out;
}

describe("sse-stream.ts — plan & render SSE streaming", () => {
  it("detects SSE requests via ?stream=1 or Accept: text/event-stream", () => {
    expect(
      wantsSseStream(
        new Request("https://darkroom.local/api/director/plan?stream=1", {
          method: "POST",
        }),
      ),
    ).toBe(true);
    expect(
      wantsSseStream(
        new Request("https://darkroom.local/api/director/render", {
          method: "POST",
          headers: { Accept: "text/event-stream" },
        }),
      ),
    ).toBe(true);
    expect(
      wantsSseStream(
        new Request("https://darkroom.local/api/director/plan", {
          method: "POST",
          headers: { Accept: "application/json" },
        }),
      ),
    ).toBe(false);
  });

  it("emits 0ms seeds immediately and streams each slot proposal as soon as its JSON object closes", async () => {
    const seeds = sampleSeeds({ count: 3, mode: "balanced" }).seeds;
    const req: PlanRequest = {
      mode: "balanced",
      aspectRatio: "2:3",
      image1PreviewBase64: "AAAA",
      image1MimeType: "image/jpeg",
    };
    const flashPayload = buildFlashPlanRequest(req, seeds);
    const enc = new TextEncoder();

    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const upstreamStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Chunk 1: slot 1 completes immediately using Gemini CRLF SSE framing
        const part1 = JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '{"proposals":[{"slot":1,"label":"暗金一号","compiledPrompt":"Using Image 1, apply warm tungsten rim glow with micro-texture and natural pores."},',
                  },
                ],
              },
            },
          ],
        });
        controller.enqueue(enc.encode(`data: ${part1}\r\n\r\n`));

        await secondChunkGate;

        // Chunk 2: slot 2 completes (slot 3 intentionally omitted to verify deterministic fallback!)
        const part2 = JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '{"slot":2,"label":"冷调二号","compiledPrompt":"Using Image 1, apply cool slate twilight shadows with micro-texture and pores."}]}',
                  },
                ],
              },
            },
          ],
        });
        controller.enqueue(enc.encode(`data: ${part2}\r\n\r\n`));
        controller.close();
      },
    });

    let capturedUrl = "";
    const fakeFetcher: typeof fetch = async (input) => {
      capturedUrl = String(input);
      return new Response(upstreamStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    };

    const sseRes = createPlanSseResponse({
      body: req,
      seeds,
      flashPayload,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      fetcher: fakeFetcher,
    });

    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let acc = "";
    let sawSeedsBeforeSlot2 = false;
    let sawSlot1BeforeRelease = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      acc += dec.decode(value, { stream: true });
      const events = parseSseEvents(acc);
      if (events.some((e) => e.event === "seeds")) {
        sawSeedsBeforeSlot2 = true;
      }
      if (
        !sawSlot1BeforeRelease &&
        events.some((e) => e.event === "proposal" && e.data.includes("暗金一号"))
      ) {
        sawSlot1BeforeRelease = true;
        releaseSecondChunk();
      }
    }

    expect(capturedUrl).toContain("gemini-3.5-flash:streamGenerateContent?alt=sse");
    expect(sawSeedsBeforeSlot2).toBe(true);
    expect(sawSlot1BeforeRelease).toBe(true);

    const allEvents = parseSseEvents(acc);
    const proposalEvents = allEvents.filter((e) => e.event === "proposal");
    expect(proposalEvents).toHaveLength(3);

    const doneEvent = allEvents.find((e) => e.event === "done");
    expect(doneEvent).toBeDefined();
    const donePayload = JSON.parse(doneEvent!.data) as {
      ok: boolean;
      proposals: Array<{ slot: number; label: string }>;
    };
    expect(donePayload.ok).toBe(true);
    expect(donePayload.proposals.map((p) => p.slot)).toEqual([1, 2, 3]);
    expect(donePayload.proposals[0].label).toBe("暗金一号");
    expect(donePayload.proposals[1].label).toBe("冷调二号");
  });

  it("streams render progress events and passes raw Gemini SSE image payload without buffering JSON in worker", async () => {
    const enc = new TextEncoder();
    const fakeImageB64 = "QUJDREVGRw==";
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/jpeg", data: fakeImageB64 } }],
          },
          finishReason: "STOP",
        },
      ],
    });

    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
        controller.close();
      },
    });

    let calledUrl = "";
    const fakeFetcher: typeof fetch = async (input) => {
      calledUrl = String(input);
      return new Response(upstreamBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const res = createRenderSseResponse({
      model: "gemini-3.1-flash-image",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 2,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      fetcher: fakeFetcher,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Render-Model")).toBe("gemini-3.1-flash-image");
    expect(res.headers.get("X-Render-Tier")).toBe("1K");

    const raw = await res.text();
    expect(calledUrl).toContain("gemini-3.1-flash-image:streamGenerateContent?alt=sse");

    const events = parseSseEvents(raw);
    const progressEvents = events
      .filter((e) => e.event === "progress")
      .map((e) => JSON.parse(e.data) as { phase: string; attempt: number });

    expect(progressEvents.some((p) => p.phase === "connecting" && p.attempt === 2)).toBe(true);
    expect(progressEvents.some((p) => p.phase === "streaming" && p.attempt === 2)).toBe(true);

    const dataEvents = events.filter((e) => e.event === "message");
    expect(dataEvents).toHaveLength(1);
    expect(dataEvents[0].data).toContain(fakeImageB64);

    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeDefined();
    expect(JSON.parse(doneEvt!.data)).toMatchObject({
      ok: true,
      attempt: 2,
    });
  });

  it("emits SSE error event cleanly when upstream render returns HTTP 503", async () => {
    const fakeFetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Overloaded" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });

    const res = createRenderSseResponse({
      model: "gemini-3.1-flash-image",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      fetcher: fakeFetcher,
    });

    const raw = await res.text();
    const events = parseSseEvents(raw);
    const errEvt = events.find((e) => e.event === "error");
    expect(errEvt).toBeDefined();
    expect(JSON.parse(errEvt!.data)).toMatchObject({
      ok: false,
      error: "Overloaded",
      upstreamStatus: 503,
      attempt: 1,
    });
  });

  it("falls back cleanly from gemini-nano-banana-3 to fallbackModel when upstream returns HTTP 503", async () => {
    const enc = new TextEncoder();
    const fakeImageB64 = "QUJDREVGRw==";
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/jpeg", data: fakeImageB64 } }],
          },
          finishReason: "STOP",
        },
      ],
    });

    const calledUrls: string[] = [];
    const fakeFetcher: typeof fetch = async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (calledUrls.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "No capacity available" } }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
          controller.close();
        },
      });
      return new Response(stream, {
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
      fetcher: fakeFetcher,
    });

    const raw = await res.text();
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[0]).toContain("gemini-nano-banana-3:streamGenerateContent?alt=sse");
    expect(calledUrls[1]).toContain("gemini-nano-banana-2.1:streamGenerateContent?alt=sse");

    const events = parseSseEvents(raw);
    const progressEvents = events
      .filter((e) => e.event === "progress")
      .map(
        (e) =>
          JSON.parse(e.data) as {
            phase: string;
            model?: string;
            fallbackFrom?: string;
          },
      );

    expect(
      progressEvents.some(
        (p) =>
          p.model === "gemini-nano-banana-2.1" &&
          p.fallbackFrom === "gemini-nano-banana-3",
      ),
    ).toBe(true);

    const dataEvents = events.filter((e) => e.event === "message");
    expect(dataEvents).toHaveLength(1);
    expect(dataEvents[0].data).toContain(fakeImageB64);

    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeDefined();
    expect(JSON.parse(doneEvt!.data)).toMatchObject({
      ok: true,
      model: "gemini-nano-banana-2.1",
      fallbackFrom: "gemini-nano-banana-3",
    });
  });

  it("emits SSE error cleanly when both primary and fallback return HTTP 503", async () => {
    const calledUrls: string[] = [];
    const fakeFetcher: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ error: { message: "Still overloaded" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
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
      fetcher: fakeFetcher,
    });

    const raw = await res.text();
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[0]).toContain("gemini-nano-banana-3:streamGenerateContent?alt=sse");
    expect(calledUrls[1]).toContain("gemini-nano-banana-2.1:streamGenerateContent?alt=sse");

    const events = parseSseEvents(raw);
    const errEvt = events.find((e) => e.event === "error");
    expect(errEvt).toBeDefined();
    expect(JSON.parse(errEvt!.data)).toMatchObject({
      ok: false,
      error: "Still overloaded",
      upstreamStatus: 503,
      model: "gemini-nano-banana-2.1",
      fallbackFrom: "gemini-nano-banana-3",
    });
  });

  it("strips multi-MB thoughtSignature in legacy inline_sse mode while preserving full image data", async () => {
    const enc = new TextEncoder();
    const fakeImageB64 = "QUJDREVGRw==";
    const hugeSignature = "S".repeat(120_000);
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: { mimeType: "image/jpeg", data: fakeImageB64 },
                thoughtSignature: hugeSignature,
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });

    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
        controller.close();
      },
    });

    const fakeFetcher: typeof fetch = async () =>
      new Response(upstreamBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      fetcher: fakeFetcher,
      delivery: "inline_sse",
    });

    const raw = await res.text();
    expect(raw.length).toBeLessThan(2000);
    expect(raw).toContain(fakeImageB64);
    expect(raw).not.toContain("SSSSSSSSSSSSSSSS");
  });

  it("supports delivery='binary_result' emitting compact image_ready event without streaming Base64 over SSE", async () => {
    const enc = new TextEncoder();
    const fakeBytes = enc.encode("JPEG_BINARY_CONTENT_123456");
    const fakeImageB64 = Buffer.from(fakeBytes).toString("base64");
    const hugeSignature = "X".repeat(100_000);
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: { mimeType: "image/jpeg", data: fakeImageB64 },
                thoughtSignature: hugeSignature,
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });

    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
        controller.close();
      },
    });

    let storedDecodedBytes = 0;
    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      delivery: "binary_result",
      fetcher: async () =>
        new Response(upstreamBody, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      onStoreBinaryResult: async (payload) => {
        storedDecodedBytes = payload.decodedBytes;
        return {
          resultId: "res-abc-123",
          mimeType: payload.mimeType,
          bytes: 88_000,
          optimized: true,
        };
      },
    });

    const raw = await res.text();
    expect(raw).not.toContain(fakeImageB64);
    expect(storedDecodedBytes).toBe(fakeBytes.byteLength);

    const events = parseSseEvents(raw);
    const readyEvt = events.find((e) => e.event === "image_ready");
    expect(readyEvt).toBeDefined();
    expect(JSON.parse(readyEvt!.data)).toMatchObject({
      ok: true,
      resultId: "res-abc-123",
      mimeType: "image/jpeg",
      bytes: 88_000,
      model: "gemini-nano-banana-3",
      optimized: true,
    });
  });

  it("emits image_inline directly on SSE when onStoreBinaryResult returns inlineBase64 (optimized 1K fast-path)", async () => {
    const enc = new TextEncoder();
    const rawB64 = Buffer.from("RAW_600KB_IMAGE").toString("base64");
    const optB64 = Buffer.from("TINY_39KB_JPEG").toString("base64");
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: { mimeType: "image/jpeg", data: rawB64 },
                thoughtSignature: "Y".repeat(50_000),
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });

    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
        controller.close();
      },
    });

    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      delivery: "binary_result",
      fetcher: async () =>
        new Response(upstreamBody, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      onStoreBinaryResult: async () => ({
        inlineBase64: optB64,
        mimeType: "image/jpeg",
        bytes: 39_500,
        optimized: true,
      }),
    });

    const raw = await res.text();
    const events = parseSseEvents(raw);
    const inlineEvt = events.find((e) => e.event === "image_inline");
    expect(inlineEvt).toBeDefined();
    expect(JSON.parse(inlineEvt!.data)).toMatchObject({
      ok: true,
      mimeType: "image/jpeg",
      base64: optB64,
      bytes: 39_500,
      optimized: true,
      model: "gemini-nano-banana-3",
    });
    expect(events.find((e) => e.event === "image_ready")).toBeUndefined();
  });

  it("falls back automatically to fallbackModel when primary model hangs past primaryHeadersMs", async () => {
    const enc = new TextEncoder();
    const fakeImageB64 = Buffer.from("FALLBACK_OK").toString("base64");
    const geminiEvent = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/jpeg", data: fakeImageB64 } }],
          },
          finishReason: "STOP",
        },
      ],
    });

    const calledUrls: string[] = [];
    const fakeFetcher: typeof fetch = async (input, init) => {
      calledUrls.push(String(input));
      if (calledUrls.length === 1) {
        // Simulate hung primary upstream until aborted by timeout
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${geminiEvent}\r\n\r\n`));
          controller.close();
        },
      });
      return new Response(stream, {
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
      fetcher: fakeFetcher,
      timeouts: {
        primaryHeadersMs: 40,
        fallbackHeadersMs: 500,
        streamIdleMs: 500,
      },
    });

    const raw = await res.text();
    expect(calledUrls).toHaveLength(2);
    expect(calledUrls[0]).toContain("gemini-nano-banana-3");
    expect(calledUrls[1]).toContain("gemini-nano-banana-2.1");

    const events = parseSseEvents(raw);
    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeDefined();
    expect(JSON.parse(doneEvt!.data)).toMatchObject({
      ok: true,
      model: "gemini-nano-banana-2.1",
      fallbackFrom: "gemini-nano-banana-3",
      fallbackReason: "TIMEOUT",
    });
  });

  it("emits UPSTREAM_STREAM_STALLED instead of hanging forever when upstream stalls mid-stream", async () => {
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {\"partial\":"));
        // never closes or enqueues again
      },
    });

    const res = createRenderSseResponse({
      model: "gemini-nano-banana-3",
      tier: "1K",
      aspectRatio: "2:3",
      geminiBody: { contents: [] },
      attempt: 1,
      baseUrl: "https://example.invalid/v1beta/models",
      apiKey: "test-key",
      delivery: "binary_result",
      fetcher: async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      onStoreBinaryResult: async () => ({
        resultId: "never",
        mimeType: "image/jpeg",
        bytes: 0,
        optimized: false,
      }),
      timeouts: {
        primaryHeadersMs: 500,
        fallbackHeadersMs: 500,
        streamIdleMs: 50,
      },
    });

    const raw = await res.text();
    const events = parseSseEvents(raw);
    const errEvt = events.find((e) => e.event === "error");
    expect(errEvt).toBeDefined();
    expect(JSON.parse(errEvt!.data)).toMatchObject({
      ok: false,
      error: "UPSTREAM_STREAM_STALLED",
      upstreamStatus: 504,
    });
  });
});
