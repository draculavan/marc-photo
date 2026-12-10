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
});
