import type {
  AspectRatio,
  DirectorProposal,
  PlanRequest,
  RenderDeliveryMode,
  RenderTier,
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
import {
  GeminiStreamExtractor,
  ThoughtSignatureStripper,
} from "./stream-extract.ts";

const encoder = new TextEncoder();

export interface RenderTimeouts {
  primaryHeadersMs: number;
  fallbackHeadersMs: number;
  streamIdleMs: number;
  streamTotalMs?: number;
}

const DEFAULT_PLAN_HEADERS_TIMEOUT_MS = 25_000;
const DEFAULT_PLAN_STREAM_IDLE_MS = 15_000;

export function getDefaultRenderTimeouts(tier: RenderTier): RenderTimeouts {
  if (tier === "4K") {
    return {
      primaryHeadersMs: 80_000,
      fallbackHeadersMs: 85_000,
      streamIdleMs: 45_000,
      streamTotalMs: 160_000,
    };
  }
  if (tier === "2K") {
    return {
      primaryHeadersMs: 50_000,
      fallbackHeadersMs: 55_000,
      streamIdleMs: 30_000,
      streamTotalMs: 110_000,
    };
  }
  return {
    primaryHeadersMs: 35_000,
    fallbackHeadersMs: 35_000,
    streamIdleMs: 25_000,
    streamTotalMs: 75_000,
  };
}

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

async function fetchWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<{ response?: Response; timedOut: boolean; error?: unknown }> {
  const ac = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    ac.abort();
  };
  if (parentSignal?.aborted) {
    ac.abort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);

  try {
    const response = await fetcher(url, {
      ...init,
      signal: ac.signal,
    });
    return { response, timedOut: false };
  } catch (err) {
    if (timedOut) {
      return { timedOut: true, error: err };
    }
    return { timedOut: false, error: err };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<{ done: boolean; value?: Uint8Array; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ done: false; timedOut: true }>(
    (resolve) => {
      timer = setTimeout(() => resolve({ done: false, timedOut: true }), idleMs);
    },
  );

  try {
    const res = await Promise.race([
      reader.read().then((r) => ({ ...r, timedOut: false as const })),
      timeoutPromise,
    ]);
    return res;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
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
  headersTimeoutMs?: number;
  streamIdleMs?: number;
}): Response {
  const {
    body,
    seeds,
    flashPayload,
    baseUrl,
    apiKey,
    signal,
    fetcher = fetch,
    headersTimeoutMs = DEFAULT_PLAN_HEADERS_TIMEOUT_MS,
    streamIdleMs = DEFAULT_PLAN_STREAM_IDLE_MS,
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
      const fetchRes = await fetchWithTimeout(
        fetcher,
        upstreamUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(flashPayload),
        },
        headersTimeoutMs,
        upstreamAc.signal,
      );

      if (fetchRes.timedOut) {
        // Recover cleanly via deterministic fallback seeds for balanced/wild rather than hanging
        if (emittedBySlot.size < expectedCount && !closed) {
          const fallbackAll = finalizePlanProposals(body, "", seeds);
          for (const prop of fallbackAll) {
            emittedBySlot.set(prop.slot, prop);
            await safeWrite(
              formatSseEvent("proposal", {
                proposal: prop,
                elapsedMs: Date.now() - t0,
              }),
            );
          }
          await safeWrite(
            formatSseEvent("done", {
              ok: true,
              mode: body.mode,
              proposals: fallbackAll,
              elapsedMs: Date.now() - t0,
            }),
          );
        }
        return;
      }

      if (fetchRes.error || !fetchRes.response) {
        throw fetchRes.error ?? new Error("Plan upstream fetch failed");
      }

      const upstream = fetchRes.response;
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

          const maybeError = (
            parsed as { error?: { message?: string; code?: number } }
          )?.error;
          if (maybeError) {
            throw Object.assign(
              new Error(maybeError.message || "Upstream stream error"),
              {
                upstreamStatus: maybeError.code ?? 502,
              },
            );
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
            const readRes = await readChunkWithIdleTimeout(reader, streamIdleMs);
            if (readRes.timedOut) {
              void reader.cancel().catch(() => {});
              break;
            }
            if (readRes.done) break;
            if (readRes.value && readRes.value.byteLength > 0) {
              bytesReceived += readRes.value.byteLength;
              sseCarry += decoder.decode(readRes.value, { stream: true });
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
          typeof (err as { upstreamStatus?: unknown })?.upstreamStatus ===
          "number"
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

export interface BinaryResultStorePayload {
  mimeType: string;
  base64Chunks: Uint8Array[];
  base64Length: number;
  decodedBytes: number;
  tier: RenderTier;
}

export interface StoredBinaryResultHandle {
  resultId?: string;
  inlineBase64?: string;
  mimeType: string;
  bytes: number;
  optimized: boolean;
}

export function createRenderSseResponse(params: {
  model: string;
  fallbackModel?: string;
  tier: RenderTier;
  aspectRatio: AspectRatio;
  geminiBody: Record<string, unknown>;
  attempt: number;
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  delivery?: RenderDeliveryMode;
  onStoreBinaryResult?: (
    payload: BinaryResultStorePayload,
  ) => Promise<StoredBinaryResultHandle>;
  timeouts?: Partial<RenderTimeouts>;
}): Response {
  const {
    model,
    fallbackModel,
    tier,
    aspectRatio,
    geminiBody,
    attempt,
    baseUrl,
    apiKey,
    signal,
    fetcher = fetch,
    delivery = "inline_sse",
    onStoreBinaryResult,
    timeouts: timeoutOverrides,
  } = params;

  const baseTimeouts = getDefaultRenderTimeouts(tier);
  const timeouts: Required<RenderTimeouts> = {
    primaryHeadersMs:
      timeoutOverrides?.primaryHeadersMs ?? baseTimeouts.primaryHeadersMs,
    fallbackHeadersMs:
      timeoutOverrides?.fallbackHeadersMs ?? baseTimeouts.fallbackHeadersMs,
    streamIdleMs: timeoutOverrides?.streamIdleMs ?? baseTimeouts.streamIdleMs,
    streamTotalMs:
      timeoutOverrides?.streamTotalMs ?? baseTimeouts.streamTotalMs ?? 110_000,
  };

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
    let activeModel = model;
    let fallbackFrom: string | undefined;
    let fallbackReason: string | undefined;
    let heartbeatPhase: "upstream_waiting" | "streaming" | "decoding" =
      "upstream_waiting";
    let lastProgressEmitMs = 0;

    const emitProgress = async (
      phase: "connecting" | "upstream_waiting" | "streaming" | "decoding",
      bytes = bytesReceived,
    ) => {
      lastProgressEmitMs = Date.now();
      await safeWrite(
        formatSseEvent("progress", {
          phase,
          elapsedMs: lastProgressEmitMs - t0,
          bytesReceived: bytes,
          attempt,
          model: activeModel,
          ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
        }),
      );
    };

    const startHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
      }
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        const now = Date.now();
        if (now - lastProgressEmitMs < 900) return;
        lastProgressEmitMs = now;
        void safeWrite(
          formatSseEvent("progress", {
            phase: heartbeatPhase,
            elapsedMs: now - t0,
            bytesReceived,
            attempt,
            model: activeModel,
            ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
          }),
        );
      }, 1000);
    };

    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    try {
      await emitProgress("connecting", 0);

      const bodyJson = JSON.stringify(geminiBody);
      const callUpstream = (targetModel: string, timeoutMs: number) =>
        fetchWithTimeout(
          fetcher,
          `${baseUrl}/${targetModel}:streamGenerateContent?alt=sse`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: bodyJson,
          },
          timeoutMs,
          upstreamAc.signal,
        );

      const useBinaryResult =
        delivery === "binary_result" && Boolean(onStoreBinaryResult);

      for (let modelPass = 0; modelPass < 2; modelPass++) {
        if (closed) return;
        const canFallback =
          modelPass === 0 &&
          Boolean(fallbackModel) &&
          fallbackModel !== activeModel &&
          !closed;
        const headersTimeoutMs =
          modelPass === 0
            ? timeouts.primaryHeadersMs
            : timeouts.fallbackHeadersMs;

        const switchToFallback = async (reasonText: string) => {
          stopHeartbeat();
          fallbackFrom = activeModel;
          fallbackReason = reasonText;
          activeModel = fallbackModel!;
          bytesReceived = 0;
          heartbeatPhase = "upstream_waiting";
          await emitProgress("upstream_waiting", 0);
        };

        heartbeatPhase = "upstream_waiting";
        startHeartbeat();
        const fetchRes = await callUpstream(activeModel, headersTimeoutMs);

        const shouldFallbackOnStatus =
          !fetchRes.timedOut &&
          fetchRes.response &&
          !fetchRes.response.ok &&
          (fetchRes.response.status === 503 || fetchRes.response.status === 429);

        if (canFallback && (fetchRes.timedOut || shouldFallbackOnStatus)) {
          const reasonText = fetchRes.timedOut
            ? "TIMEOUT"
            : `HTTP ${fetchRes.response!.status}`;
          if (fetchRes.response) {
            await readUpstreamErrorText(fetchRes.response);
          }
          await switchToFallback(reasonText);
          continue;
        }

        if (fetchRes.timedOut) {
          stopHeartbeat();
          await safeWrite(
            formatSseEvent("error", {
              ok: false,
              error: "UPSTREAM_TIMEOUT",
              upstreamStatus: 504,
              elapsedMs: Date.now() - t0,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
          return;
        }

        if (fetchRes.error || !fetchRes.response) {
          stopHeartbeat();
          throw fetchRes.error ?? new Error("Upstream render fetch failed");
        }

        const upstream = fetchRes.response;

        if (!upstream.ok) {
          stopHeartbeat();
          const errMsg = await readUpstreamErrorText(upstream);
          await safeWrite(
            formatSseEvent("error", {
              ok: false,
              error: errMsg,
              upstreamStatus: upstream.status,
              elapsedMs: Date.now() - t0,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
          return;
        }

        if (!upstream.body) {
          stopHeartbeat();
          await safeWrite(
            formatSseEvent("error", {
              ok: false,
              error: "EMPTY_UPSTREAM_BODY",
              upstreamStatus: upstream.status,
              elapsedMs: Date.now() - t0,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
          return;
        }

        await emitProgress("streaming", 0);

        const reader = upstream.body.getReader();
        const streamDeadlineMs = Date.now() + timeouts.streamTotalMs;

        if (useBinaryResult && onStoreBinaryResult) {
          // Fast path: extract ONLY inlineData.data Base64 chunks (dropping 52%-75% thoughtSignature!),
          // keep SSE progress heartbeats alive during slow Gemini body waits AND env.IMAGES / SQLite storage,
          // and auto-fallback if the primary model stalls after sending 200 headers.
          const extractor = new GeminiStreamExtractor();
          let stalled = false;
          heartbeatPhase = "streaming";
          startHeartbeat();

          try {
            while (!closed) {
              const remainingTotalMs = streamDeadlineMs - Date.now();
              if (remainingTotalMs <= 0) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              const readRes = await readChunkWithIdleTimeout(
                reader,
                Math.min(timeouts.streamIdleMs, remainingTotalMs),
              );
              if (readRes.timedOut) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              if (readRes.done) break;
              if (readRes.value && readRes.value.byteLength > 0) {
                bytesReceived += readRes.value.byteLength;
                extractor.feed(readRes.value);
                const now = Date.now();
                if (now - lastProgressEmitMs >= 700) {
                  await emitProgress("streaming", bytesReceived);
                }
              }
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }

          if (closed) {
            stopHeartbeat();
            return;
          }

          if (stalled) {
            if (canFallback) {
              await switchToFallback("TIMEOUT");
              continue;
            }
            stopHeartbeat();
            await safeWrite(
              formatSseEvent("error", {
                ok: false,
                error: "UPSTREAM_STREAM_STALLED",
                upstreamStatus: 504,
                elapsedMs: Date.now() - t0,
                attempt,
                model: activeModel,
                ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
              }),
            );
            return;
          }

          const extracted = extractor.finish();
          if (extracted.error) {
            stopHeartbeat();
            await safeWrite(
              formatSseEvent("error", {
                ok: false,
                error:
                  extracted.error.message ??
                  extracted.error.status ??
                  "上游生成错误",
                upstreamStatus: extracted.error.code ?? 502,
                elapsedMs: Date.now() - t0,
                attempt,
                model: activeModel,
                ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
              }),
            );
            return;
          }

          if (
            extracted.decodedBytes === 0 ||
            extracted.base64Chunks.length === 0
          ) {
            stopHeartbeat();
            const reason =
              extracted.finishReason || extracted.blockReason || "NO_IMAGE";
            const hint = extracted.textHints.join(" ").trim();
            await safeWrite(
              formatSseEvent("error", {
                ok: false,
                error: hint
                  ? `未返回成片 (${reason}): ${hint.slice(0, 120)}`
                  : `未返回成片 (${reason})`,
                elapsedMs: Date.now() - t0,
                attempt,
                model: activeModel,
                ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
              }),
            );
            return;
          }

          heartbeatPhase = "decoding";
          const stored = await onStoreBinaryResult({
            mimeType: extracted.mimeType,
            base64Chunks: extracted.base64Chunks,
            base64Length: extracted.base64Length,
            decodedBytes: extracted.decodedBytes,
            tier,
          });
          stopHeartbeat();

          if (closed) return;

          if (stored.inlineBase64) {
            await safeWrite(
              formatSseEvent("image_inline", {
                ok: true,
                mimeType: stored.mimeType,
                base64: stored.inlineBase64,
                bytes: stored.bytes,
                elapsedMs: Date.now() - t0,
                attempt,
                model: activeModel,
                ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
                optimized: stored.optimized,
              }),
            );
          } else if (stored.resultId) {
            await safeWrite(
              formatSseEvent("image_ready", {
                ok: true,
                resultId: stored.resultId,
                mimeType: stored.mimeType,
                bytes: stored.bytes,
                elapsedMs: Date.now() - t0,
                attempt,
                model: activeModel,
                ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
                optimized: stored.optimized,
              }),
            );
          }

          await safeWrite(
            formatSseEvent("done", {
              ok: true,
              elapsedMs: Date.now() - t0,
              bytesReceived: stored.bytes,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
          return;
        }

        // Legacy inline_sse passthrough: keep heartbeat alive until the first raw upstream byte
        // is emitted, then stop heartbeat so raw SSE/JSON frames are never interleaved.
        const contentType = upstream.headers.get("content-type") || "";
        const stripper = new ThoughtSignatureStripper();
        let stalled = false;
        let emittedRaw = false;

        try {
          if (contentType.includes("text/event-stream")) {
            while (!closed) {
              const remainingTotalMs = streamDeadlineMs - Date.now();
              if (remainingTotalMs <= 0) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              const readRes = await readChunkWithIdleTimeout(
                reader,
                Math.min(timeouts.streamIdleMs, remainingTotalMs),
              );
              if (readRes.timedOut) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              if (readRes.done) break;
              if (readRes.value && readRes.value.byteLength > 0) {
                const outSlices: Uint8Array[] = [];
                stripper.process(readRes.value, (slice) => {
                  if (slice.byteLength > 0) outSlices.push(slice);
                });
                if (outSlices.length > 0 && !emittedRaw) {
                  stopHeartbeat();
                  emittedRaw = true;
                }
                for (const slice of outSlices) {
                  bytesReceived += slice.byteLength;
                  await safeWrite(slice);
                }
              }
            }
            stopHeartbeat();
            if (!closed && !stalled) {
              await safeWrite("\n\n");
            }
          } else {
            // Plain JSON response: strip thoughtSignature and wrap line-by-line into SSE
            const decoder = new TextDecoder();
            let carry = "";
            while (!closed) {
              const remainingTotalMs = streamDeadlineMs - Date.now();
              if (remainingTotalMs <= 0) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              const readRes = await readChunkWithIdleTimeout(
                reader,
                Math.min(timeouts.streamIdleMs, remainingTotalMs),
              );
              if (readRes.timedOut) {
                stalled = true;
                void reader.cancel().catch(() => {});
                break;
              }
              if (readRes.done) break;
              if (readRes.value && readRes.value.byteLength > 0) {
                const outSlices: Uint8Array[] = [];
                stripper.process(readRes.value, (slice) => {
                  if (slice.byteLength > 0) outSlices.push(slice);
                });
                if (outSlices.length > 0 && !emittedRaw) {
                  stopHeartbeat();
                  emittedRaw = true;
                  await safeWrite("event: gemini_json\n");
                }
                for (const slice of outSlices) {
                  bytesReceived += slice.byteLength;
                  carry += decoder.decode(slice, { stream: true });
                  const lines = carry.split(/\r?\n/);
                  carry = lines.pop() ?? "";
                  for (const line of lines) {
                    await safeWrite(`data: ${line}\n`);
                  }
                }
              }
            }
            stopHeartbeat();
            carry += decoder.decode();
            if (carry && !closed && !stalled) {
              if (!emittedRaw) {
                emittedRaw = true;
                await safeWrite("event: gemini_json\n");
              }
              await safeWrite(`data: ${carry}\n`);
            }
            if (!closed && !stalled && emittedRaw) {
              await safeWrite("\n");
            }
          }
        } finally {
          stopHeartbeat();
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }

        if (stalled && !closed) {
          if (canFallback && !emittedRaw) {
            await switchToFallback("TIMEOUT");
            continue;
          }
          await safeWrite(
            formatSseEvent("error", {
              ok: false,
              error: "UPSTREAM_STREAM_STALLED",
              upstreamStatus: 504,
              elapsedMs: Date.now() - t0,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
          return;
        }

        if (!closed) {
          await safeWrite(
            formatSseEvent("done", {
              ok: true,
              elapsedMs: Date.now() - t0,
              bytesReceived,
              attempt,
              model: activeModel,
              ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
            }),
          );
        }
        return;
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
            model: activeModel,
            ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
          }),
        );
      }
    } finally {
      stopHeartbeat();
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
