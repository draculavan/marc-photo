import type {
  DirectorProposal,
  PlanRequest,
  RenderTier,
  AspectRatio,
} from "../shared/contracts.ts";
import {
  buildPreliminaryPlanSlots,
  extractCompletedProposalObjects,
  extractFlashJsonText,
  finalizePlanProposals,
  finalizeSinglePlanProposal,
  type RawFlashProposal,
} from "./director/prompt-compiler.ts";
import type { SampledSeed } from "./director/style-dice.ts";

const encoder = new TextEncoder();

export function wantsSseStream(request: Request): boolean {
  try {
    const url = new URL(request.url);
    if (url.searchParams.get("stream") === "1") {
      return true;
    }
  } catch {
    // ignore malformed relative URLs
  }
  const accept = request.headers.get("Accept") || "";
  return accept.includes("text/event-stream");
}

export function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function readUpstreamErrorText(upstream: Response): Promise<string> {
  try {
    const raw = (await upstream.text()).slice(0, 2000);
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        return parsed.error.message;
      }
    } catch {
      // ignore JSON parse failure on error body
    }
    return raw || `Upstream HTTP ${upstream.status}`;
  } catch {
    return `Upstream HTTP ${upstream.status}`;
  }
}

export function createPlanSseResponse(params: {
  body: PlanRequest;
  seeds: SampledSeed[];
  flashPayload: Record<string, unknown>;
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Response {
  const {
    body,
    seeds,
    flashPayload,
    baseUrl,
    apiKey,
    signal,
    fetcher = fetch,
  } = params;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const upstreamAc = new AbortController();
  let closed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const safeWrite = async (chunk: Uint8Array | string) => {
    if (closed) return;
    try {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      await writer.write(bytes);
    } catch {
      closed = true;
      upstreamAc.abort();
    }
  };

  const onClientAbort = () => {
    closed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    upstreamAc.abort();
    void writer.abort().catch(() => {});
  };
  signal?.addEventListener("abort", onClientAbort, { once: true });

  void (async () => {
    const t0 = Date.now();
    let bytesReceived = 0;
    let textAcc = "";
    const emittedBySlot = new Map<number, DirectorProposal>();
    const expectedCount =
      body.mode === "balanced" || body.mode === "wild"
        ? Math.min(3, seeds.length)
        : 1;

    try {
      // 1. Emit 0ms preliminary gene slots immediately
      const preliminarySlots = buildPreliminaryPlanSlots(body, seeds);
      await safeWrite(
        formatSseEvent("seeds", {
          ok: true,
          mode: body.mode,
          elapsedMs: Date.now() - t0,
          slots: preliminarySlots,
        }),
      );

      // 2. Heartbeat while waiting for Flash stream chunks
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        void safeWrite(
          formatSseEvent("heartbeat", {
            phase: "planning",
            elapsedMs: Date.now() - t0,
            bytesReceived,
          }),
        );
      }, 800);

      const upstreamUrl = `${baseUrl}/gemini-3.5-flash:streamGenerateContent?alt=sse`;
      const upstream = await fetcher(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(flashPayload),
        signal: upstreamAc.signal,
      });

      if (!upstream.ok) {
        const errMsg = await readUpstreamErrorText(upstream);
        await safeWrite(
          formatSseEvent("error", {
            ok: false,
            error: errMsg,
            upstreamStatus: upstream.status,
            elapsedMs: Date.now() - t0,
          }),
        );
        return;
      }

      const emitCompletedItem = async (
        rawItem: RawFlashProposal,
        ordinalIndex: number,
      ) => {
        let targetIndex = ordinalIndex;
        if (expectedCount > 1) {
          const parsedSlot = Number(rawItem?.slot);
          if (
            Number.isInteger(parsedSlot) &&
            parsedSlot >= 1 &&
            parsedSlot <= expectedCount &&
            !emittedBySlot.has(parsedSlot)
          ) {
            targetIndex = parsedSlot - 1;
          } else {
            const firstMissing = [1, 2, 3].find(
              (s) => s <= expectedCount && !emittedBySlot.has(s),
            );
            targetIndex = (firstMissing ?? 1) - 1;
          }
        } else {
          targetIndex = 0;
        }

        const slotNum = expectedCount > 1 ? targetIndex + 1 : 1;
        if (emittedBySlot.has(slotNum)) return;

        const proposal = finalizeSinglePlanProposal(
          body,
          rawItem,
          targetIndex,
          seeds,
        );
        emittedBySlot.set(proposal.slot, proposal);
        await safeWrite(
          formatSseEvent("proposal", {
            proposal,
            elapsedMs: Date.now() - t0,
          }),
        );
      };

      const contentType = upstream.headers.get("content-type") || "";
      let processedItemsCount = 0;

      if (upstream.body && contentType.includes("text/event-stream")) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let sseCarry = "";

        const handleSseBlock = async (block: string) => {
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length === 0) return;
          const jsonText = dataLines.join("\n").trim();
          if (!jsonText || jsonText === "[DONE]") return;

          let parsed: unknown;
          try {
            parsed = JSON.parse(jsonText);
          } catch {
            return;
          }

          const maybeError = (parsed as { error?: { message?: string; code?: number } })?.error;
          if (maybeError) {
            throw Object.assign(new Error(maybeError.message || "Upstream stream error"), {
              upstreamStatus: maybeError.code ?? 502,
            });
          }

          const deltaText = extractFlashJsonText(parsed);
          if (deltaText) {
            textAcc += deltaText;
            const extracted = extractCompletedProposalObjects(textAcc);
            while (processedItemsCount < extracted.items.length) {
              const item = extracted.items[processedItemsCount];
              processedItemsCount++;
              await emitCompletedItem(item, processedItemsCount - 1);
            }
          }
        };

        try {
          while (!closed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesReceived += value.byteLength;
              sseCarry += decoder.decode(value, { stream: true });
              const blocks = sseCarry.split(/\r?\n\r?\n/);
              sseCarry = blocks.pop() || "";
              for (const block of blocks) {
                if (block.trim()) {
                  await handleSseBlock(block);
                }
              }
            }
          }
          sseCarry += decoder.decode();
          if (sseCarry.trim() && !closed) {
            await handleSseBlock(sseCarry);
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
      } else {
        const rawJsonText = await upstream.text();
        bytesReceived += encoder.encode(rawJsonText).byteLength;
        try {
          const parsed = JSON.parse(rawJsonText);
          const extracted = extractFlashJsonText(parsed);
          if (extracted) {
            textAcc = extracted;
          }
        } catch {
          textAcc = rawJsonText;
        }
      }

      if (closed) return;

      // Ensure any unemitted slots are finalized via full parser / deterministic fallback
      if (emittedBySlot.size < expectedCount) {
        const fallbackAll = finalizePlanProposals(body, textAcc, seeds);
        for (const prop of fallbackAll) {
          if (!emittedBySlot.has(prop.slot)) {
            emittedBySlot.set(prop.slot, prop);
            await safeWrite(
              formatSseEvent("proposal", {
                proposal: prop,
                elapsedMs: Date.now() - t0,
              }),
            );
          }
        }
      }

      const orderedProposals = Array.from(emittedBySlot.values()).sort(
        (a, b) => a.slot - b.slot,
      );

      await safeWrite(
        formatSseEvent("done", {
          ok: true,
          mode: body.mode,
          proposals: orderedProposals,
          elapsedMs: Date.now() - t0,
        }),
      );
    } catch (err) {
      if (!closed && !upstreamAc.signal.aborted) {
        const msg = err instanceof Error ? err.message : "Plan stream error";
        const upstreamStatus =
          typeof (err as { upstreamStatus?: unknown })?.upstreamStatus === "number"
            ? (err as { upstreamStatus: number }).upstreamStatus
            : undefined;
        await safeWrite(
          formatSseEvent("error", {
            ok: false,
            error: msg,
            ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
            elapsedMs: Date.now() - t0,
          }),
        );
      }
    } finally {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      signal?.removeEventListener("abort", onClientAbort);
      if (!closed) {
        closed = true;
        await writer.close().catch(() => {});
      }
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

export function createRenderSseResponse(params: {
  model: string;
  tier: RenderTier;
  aspectRatio: AspectRatio;
  geminiBody: Record<string, unknown>;
  attempt: number;
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Response {
  const {
    model,
    tier,
    aspectRatio,
    geminiBody,
    attempt,
    baseUrl,
    apiKey,
    signal,
    fetcher = fetch,
  } = params;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const upstreamAc = new AbortController();
  let closed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const safeWrite = async (chunk: Uint8Array | string) => {
    if (closed) return;
    try {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      await writer.write(bytes);
    } catch {
      closed = true;
      upstreamAc.abort();
    }
  };

  const onClientAbort = () => {
    closed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    upstreamAc.abort();
    void writer.abort().catch(() => {});
  };
  signal?.addEventListener("abort", onClientAbort, { once: true });

  void (async () => {
    const t0 = Date.now();
    let bytesReceived = 0;

    try {
      await safeWrite(
        formatSseEvent("progress", {
          phase: "connecting",
          elapsedMs: 0,
          bytesReceived: 0,
          attempt,
        }),
      );

      heartbeatTimer = setInterval(() => {
        if (closed) return;
        void safeWrite(
          formatSseEvent("progress", {
            phase: "upstream_waiting",
            elapsedMs: Date.now() - t0,
            bytesReceived,
            attempt,
          }),
        );
      }, 800);

      const upstreamUrl = `${baseUrl}/${model}:streamGenerateContent?alt=sse`;
      const upstream = await fetcher(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(geminiBody),
        signal: upstreamAc.signal,
      });

      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      if (!upstream.ok) {
        const errMsg = await readUpstreamErrorText(upstream);
        await safeWrite(
          formatSseEvent("error", {
            ok: false,
            error: errMsg,
            upstreamStatus: upstream.status,
            elapsedMs: Date.now() - t0,
            attempt,
          }),
        );
        return;
      }

      if (!upstream.body) {
        await safeWrite(
          formatSseEvent("error", {
            ok: false,
            error: "EMPTY_UPSTREAM_BODY",
            upstreamStatus: upstream.status,
            elapsedMs: Date.now() - t0,
            attempt,
          }),
        );
        return;
      }

      await safeWrite(
        formatSseEvent("progress", {
          phase: "streaming",
          elapsedMs: Date.now() - t0,
          bytesReceived: 0,
          attempt,
        }),
      );

      const contentType = upstream.headers.get("content-type") || "";
      const reader = upstream.body.getReader();

      try {
        if (contentType.includes("text/event-stream")) {
          // Zero-copy streaming passthrough: never decode or JSON-parse multi-MB Base64 in Worker/DO
          while (!closed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesReceived += value.byteLength;
              await safeWrite(value);
            }
          }
          if (!closed) {
            await safeWrite("\n\n");
          }
        } else {
          // Safe line-by-line passthrough for plain JSON responses without JSON.parse in DO
          const decoder = new TextDecoder();
          let carry = "";
          await safeWrite("event: gemini_json\n");
          while (!closed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              bytesReceived += value.byteLength;
              carry += decoder.decode(value, { stream: true });
              const lines = carry.split(/\r?\n/);
              carry = lines.pop() ?? "";
              for (const line of lines) {
                await safeWrite(`data: ${line}\n`);
              }
            }
          }
          carry += decoder.decode();
          if (carry && !closed) {
            await safeWrite(`data: ${carry}\n`);
          }
          if (!closed) {
            await safeWrite("\n");
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      if (!closed) {
        await safeWrite(
          formatSseEvent("done", {
            ok: true,
            elapsedMs: Date.now() - t0,
            bytesReceived,
            attempt,
          }),
        );
      }
    } catch (err) {
      if (!closed && !upstreamAc.signal.aborted) {
        const msg = err instanceof Error ? err.message : "Render stream error";
        await safeWrite(
          formatSseEvent("error", {
            ok: false,
            error: msg,
            elapsedMs: Date.now() - t0,
            attempt,
          }),
        );
      }
    } finally {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      signal?.removeEventListener("abort", onClientAbort);
      if (!closed) {
        closed = true;
        await writer.close().catch(() => {});
      }
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Render-Model": model,
      "X-Render-Tier": tier,
      "X-Render-Aspect": aspectRatio,
    },
  });
}
