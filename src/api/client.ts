import type {
  ApiErrorResponse,
  AspectRatio,
  AuthVerifyResponse,
  DirectorProposal,
  PlanMode,
  PlanPreliminarySlot,
  PlanRequest,
  PlanResponse,
  RecipeMutationRequest,
  RecipeMutationResponse,
  RecipeRecord,
  RecipesListResponse,
  RenderProgressEvent,
  RenderRequest,
  RenderTier,
} from "../../shared/contracts";

export const PASSCODE_STORAGE_KEY = "marcphoto_passcode";
const PASSCODE_HEADER = "X-Darkroom-Passcode";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly upstreamStatus?: number;

  constructor(
    message: string,
    options: { status: number; code?: string; upstreamStatus?: number }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = options.status;
    this.code = options.code ?? "API_ERROR";
    this.upstreamStatus = options.upstreamStatus;
  }
}

export class UnauthorizedError extends ApiError {
  constructor(message = "暗房口令无效或已过期") {
    super(message, { status: 401, code: "UNAUTHORIZED" });
    this.name = "UnauthorizedError";
  }
}

export class RenderError extends ApiError {
  readonly retryable: boolean;
  readonly reason?: string;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      retryable: boolean;
      reason?: string;
      upstreamStatus?: number;
    }
  ) {
    super(message, {
      status: options.status ?? 500,
      code: options.code ?? "RENDER_ERROR",
      upstreamStatus: options.upstreamStatus,
    });
    this.name = "RenderError";
    this.retryable = options.retryable;
    this.reason = options.reason;
  }
}

export function isUnauthorizedError(err: unknown): err is UnauthorizedError {
  return (
    err instanceof UnauthorizedError ||
    (err instanceof ApiError &&
      err.status === 401 &&
      err.code === "UNAUTHORIZED" &&
      err.upstreamStatus === undefined)
  );
}

export function isRenderError(err: unknown): err is RenderError {
  return err instanceof RenderError;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export interface RenderResult {
  objectUrl: string;
  blob: Blob;
  mimeType: string;
  model: string;
  tier: RenderTier;
  aspectRatio: AspectRatio;
}

export interface PlanStreamCallbacks {
  onUploadProgress?: (loadedBytes: number, totalBytes: number, done: boolean) => void;
  onSeeds?: (slots: PlanPreliminarySlot[], elapsedMs: number) => void;
  onHeartbeat?: (elapsedMs: number, bytesReceived: number) => void;
  onProposal?: (proposal: DirectorProposal, elapsedMs: number) => void;
}

export interface RenderStreamCallbacks {
  onUploadProgress?: (loadedBytes: number, totalBytes: number, done: boolean) => void;
  onProgress?: (event: RenderProgressEvent) => void;
}

let unauthorizedHandler: (() => void) | null = null;

export function setOnUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function getStoredPasscode(): string {
  try {
    return window.localStorage.getItem(PASSCODE_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setStoredPasscode(passcode: string): void {
  try {
    window.localStorage.setItem(PASSCODE_STORAGE_KEY, passcode);
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function clearStoredPasscode(): void {
  try {
    window.localStorage.removeItem(PASSCODE_STORAGE_KEY);
  } catch {
    // Ignore storage access failures
  }
}

function handleUnauthorized(): never {
  clearStoredPasscode();
  unauthorizedHandler?.();
  throw new UnauthorizedError();
}

function parseErrorJsonText(text: string): ApiErrorResponse | null {
  try {
    if (!text) return null;
    const parsed = JSON.parse(text) as Partial<ApiErrorResponse>;
    if (parsed && typeof parsed.error === "string") {
      return {
        ok: false,
        error: parsed.error,
        upstreamStatus:
          typeof parsed.upstreamStatus === "number" ? parsed.upstreamStatus : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function parseErrorPayload(response: Response): Promise<ApiErrorResponse | null> {
  try {
    return parseErrorJsonText(await response.text());
  } catch {
    return null;
  }
}

async function authorizedFetch(
  input: string,
  init: RequestInit & { passcodeOverride?: string } = {}
): Promise<Response> {
  const { passcodeOverride, headers: customHeaders, ...restInit } = init;
  const passcode = (passcodeOverride ?? getStoredPasscode()).trim();

  const headers = new Headers(customHeaders);
  if (passcode) {
    headers.set(PASSCODE_HEADER, passcode);
  }

  const response = await fetch(input, {
    ...restInit,
    headers,
  });

  if (response.status === 401) {
    const inspectTarget =
      typeof response.clone === "function" ? response.clone() : response;
    const errPayload = await parseErrorPayload(inspectTarget);
    if (
      !errPayload ||
      (errPayload.error === "UNAUTHORIZED" &&
        errPayload.upstreamStatus === undefined)
    ) {
      handleUnauthorized();
    }
  }

  return response;
}

export async function verifyPasscode(
  passcode: string,
  signal?: AbortSignal
): Promise<AuthVerifyResponse> {
  const trimmed = passcode.trim();
  if (!trimmed) {
    handleUnauthorized();
  }

  const response = await authorizedFetch("/api/auth/verify", {
    method: "POST",
    passcodeOverride: trimmed,
    signal,
  });

  if (!response.ok) {
    const errPayload = await parseErrorPayload(response);
    throw new ApiError(errPayload?.error ?? `鉴权服务异常 (${response.status})`, {
      status: response.status,
      code: errPayload?.error,
      upstreamStatus: errPayload?.upstreamStatus,
    });
  }

  const data = (await response.json()) as Partial<AuthVerifyResponse>;
  if (!data.ok) {
    throw new ApiError("鉴权响应格式异常", { status: response.status });
  }

  setStoredPasscode(trimmed);
  return { ok: true };
}

interface SseDispatchResult {
  status: number;
  headers: Record<string, string>;
}

function parseSseBlock(block: string): { event: string; data: string } | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    if (rawLine.startsWith("event:")) {
      event = rawLine.slice(6).trim() || "message";
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

function postSseStream(params: {
  url: string;
  bodyText: string;
  signal?: AbortSignal;
  onUploadProgress?: (loadedBytes: number, totalBytes: number, done: boolean) => void;
  onSseEvent: (event: string, data: string) => void;
  onRawBytesDelta?: (deltaBytes: number, totalReceivedBytes: number) => void;
  onNonSseJson?: (rawText: string, status: number, headers: Record<string, string>) => void;
}): Promise<SseDispatchResult> {
  const {
    url,
    bodyText,
    signal,
    onUploadProgress,
    onSseEvent,
    onRawBytesDelta,
    onNonSseJson,
  } = params;

  const totalPayloadBytes = new TextEncoder().encode(bodyText).byteLength;
  const passcode = getStoredPasscode().trim();

  if (typeof XMLHttpRequest === "undefined") {
    return (async () => {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      onUploadProgress?.(0, totalPayloadBytes, false);
      const response = await authorizedFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: bodyText,
        signal,
      });
      onUploadProgress?.(totalPayloadBytes, totalPayloadBytes, true);

      const headerMap: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        headerMap[k.toLowerCase()] = v;
      });

      if (!response.ok) {
        const errPayload = await parseErrorPayload(response);
        throw new ApiError(errPayload?.error ?? `服务请求失败 (${response.status})`, {
          status: response.status,
          code: errPayload?.error,
          upstreamStatus: errPayload?.upstreamStatus,
        });
      }

      const contentType = response.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream")) {
        const raw = await response.text();
        onNonSseJson?.(raw, response.status, headerMap);
        return { status: response.status, headers: headerMap };
      }

      const reader = response.body?.getReader();
      if (!reader) {
        return { status: response.status, headers: headerMap };
      }
      const decoder = new TextDecoder();
      let carry = "";
      let totalReceived = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalReceived += value.byteLength;
            onRawBytesDelta?.(value.byteLength, totalReceived);
            carry += decoder.decode(value, { stream: true });
            if (carry.includes("\n\n") || carry.includes("\r\n\r\n")) {
              const blocks = carry.split(/\r?\n\r?\n/);
              carry = blocks.pop() ?? "";
              for (const block of blocks) {
                const parsed = parseSseBlock(block);
                if (parsed) onSseEvent(parsed.event, parsed.data);
              }
            }
          }
        }
        carry += decoder.decode();
        if (carry.trim()) {
          for (const block of carry.split(/\r?\n\r?\n/)) {
            const parsed = parseSseBlock(block);
            if (parsed) onSseEvent(parsed.event, parsed.data);
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      return { status: response.status, headers: headerMap };
    })();
  }

  return new Promise<SseDispatchResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    let processedIdx = 0;
    let sseCarry = "";
    let totalReceived = 0;
    let uploadMarkedDone = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      xhr.abort();
      fail(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const parseHeaderMap = (): Record<string, string> => {
      const map: Record<string, string> = {};
      const rawHeaders = xhr.getAllResponseHeaders();
      for (const line of rawHeaders.split(/\r?\n/)) {
        const colonIdx = line.indexOf(":");
        if (colonIdx > 0) {
          map[line.slice(0, colonIdx).trim().toLowerCase()] = line
            .slice(colonIdx + 1)
            .trim();
        }
      }
      return map;
    };

    const drainSseDelta = (flushRemaining: boolean) => {
      if (xhr.status < 200 || xhr.status >= 300) return;
      const contentType = (xhr.getResponseHeader("content-type") || "").toLowerCase();
      if (!contentType.includes("text/event-stream")) return;

      const text = xhr.responseText || "";
      if (text.length > processedIdx) {
        const delta = text.slice(processedIdx);
        processedIdx = text.length;
        totalReceived += delta.length;
        onRawBytesDelta?.(delta.length, totalReceived);
        sseCarry += delta;

        if (sseCarry.includes("\n\n") || sseCarry.includes("\r\n\r\n")) {
          const blocks = sseCarry.split(/\r?\n\r?\n/);
          sseCarry = blocks.pop() ?? "";
          for (const block of blocks) {
            const parsed = parseSseBlock(block);
            if (parsed) onSseEvent(parsed.event, parsed.data);
          }
        }
      }

      if (flushRemaining && sseCarry.trim()) {
        const trailing = sseCarry;
        sseCarry = "";
        for (const block of trailing.split(/\r?\n\r?\n/)) {
          const parsed = parseSseBlock(block);
          if (parsed) onSseEvent(parsed.event, parsed.data);
        }
      }
    };

    xhr.open("POST", url, true);
    xhr.responseType = "text";
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("Accept", "text/event-stream");
    if (passcode) {
      xhr.setRequestHeader(PASSCODE_HEADER, passcode);
    }

    onUploadProgress?.(0, totalPayloadBytes, false);

    xhr.upload.onprogress = (ev) => {
      if (settled || uploadMarkedDone) return;
      const total = ev.lengthComputable && ev.total > 0 ? ev.total : totalPayloadBytes;
      const loaded = Math.min(total, ev.loaded);
      onUploadProgress?.(loaded, total, false);
    };

    xhr.upload.onload = () => {
      if (settled || uploadMarkedDone) return;
      uploadMarkedDone = true;
      onUploadProgress?.(totalPayloadBytes, totalPayloadBytes, true);
    };

    xhr.onprogress = () => {
      if (settled) return;
      if (!uploadMarkedDone) {
        uploadMarkedDone = true;
        onUploadProgress?.(totalPayloadBytes, totalPayloadBytes, true);
      }
      drainSseDelta(false);
    };

    xhr.onload = () => {
      if (settled) return;
      if (!uploadMarkedDone) {
        uploadMarkedDone = true;
        onUploadProgress?.(totalPayloadBytes, totalPayloadBytes, true);
      }

      const headers = parseHeaderMap();

      if (xhr.status === 401) {
        const errPayload = parseErrorJsonText(xhr.responseText || "");
        if (
          !errPayload ||
          (errPayload.error === "UNAUTHORIZED" &&
            errPayload.upstreamStatus === undefined)
        ) {
          settled = true;
          cleanup();
          try {
            handleUnauthorized();
          } catch (unauthErr) {
            reject(unauthErr);
          }
          return;
        }
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        const errPayload = parseErrorJsonText(xhr.responseText || "");
        fail(
          new ApiError(errPayload?.error ?? `服务请求失败 (${xhr.status})`, {
            status: xhr.status,
            code: errPayload?.error,
            upstreamStatus: errPayload?.upstreamStatus,
          })
        );
        return;
      }

      const contentType = (xhr.getResponseHeader("content-type") || "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        drainSseDelta(true);
      } else {
        onNonSseJson?.(xhr.responseText || "", xhr.status, headers);
      }

      settled = true;
      cleanup();
      resolve({ status: xhr.status, headers });
    };

    xhr.onerror = () => {
      fail(new RenderError("网络连接中断", { retryable: true, code: "NETWORK_ERROR" }));
    };

    xhr.onabort = () => {
      fail(new DOMException("Aborted", "AbortError"));
    };

    xhr.send(bodyText);
  });
}

export async function planDirectorStream(
  req: PlanRequest,
  callbacks: PlanStreamCallbacks = {},
  signal?: AbortSignal
): Promise<PlanResponse> {
  const streamedProposals = new Map<number, DirectorProposal>();
  let finalResponse: PlanResponse | null = null;
  let streamErr: { error: string; upstreamStatus?: number } | null = null;

  await postSseStream({
    url: "/api/director/plan",
    bodyText: JSON.stringify(req),
    signal,
    onUploadProgress: callbacks.onUploadProgress,
    onSseEvent: (event, data) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (event === "seeds") {
        const slots = Array.isArray(parsed.slots)
          ? (parsed.slots as PlanPreliminarySlot[])
          : [];
        const elapsedMs = typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : 0;
        callbacks.onSeeds?.(slots, elapsedMs);
      } else if (event === "heartbeat") {
        const elapsedMs = typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : 0;
        const bytesReceived =
          typeof parsed.bytesReceived === "number" ? parsed.bytesReceived : 0;
        callbacks.onHeartbeat?.(elapsedMs, bytesReceived);
      } else if (event === "proposal") {
        const proposal = parsed.proposal as DirectorProposal | undefined;
        const elapsedMs = typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : 0;
        if (proposal && typeof proposal.slot === "number") {
          streamedProposals.set(proposal.slot, proposal);
          callbacks.onProposal?.(proposal, elapsedMs);
        }
      } else if (event === "done") {
        if (parsed.ok && Array.isArray(parsed.proposals)) {
          finalResponse = {
            ok: true,
            mode: (parsed.mode as PlanMode | undefined) ?? req.mode,
            proposals: parsed.proposals as DirectorProposal[],
          };
        }
      } else if (event === "error") {
        streamErr = {
          error: typeof parsed.error === "string" ? parsed.error : "导演规划失败",
          upstreamStatus:
            typeof parsed.upstreamStatus === "number"
              ? parsed.upstreamStatus
              : undefined,
        };
      }
    },
    onNonSseJson: (rawText, status) => {
      try {
        const parsed = JSON.parse(rawText) as Partial<PlanResponse>;
        if (!parsed.ok || !Array.isArray(parsed.proposals)) {
          throw new ApiError("导演规划返回结构异常", { status });
        }
        finalResponse = parsed as PlanResponse;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError("导演规划返回结构异常", { status });
      }
    },
  });

  if (streamErr) {
    const errInfo = streamErr as { error: string; upstreamStatus?: number };
    throw new ApiError(errInfo.error, {
      status: errInfo.upstreamStatus ?? 502,
      upstreamStatus: errInfo.upstreamStatus,
    });
  }

  if (finalResponse) {
    return finalResponse;
  }

  if (streamedProposals.size > 0) {
    return {
      ok: true,
      mode: req.mode,
      proposals: Array.from(streamedProposals.values()).sort(
        (a, b) => a.slot - b.slot
      ),
    };
  }

  throw new ApiError("导演规划返回结构异常", { status: 502 });
}

export async function planDirector(
  req: PlanRequest,
  signal?: AbortSignal
): Promise<PlanResponse> {
  return planDirectorStream(req, {}, signal);
}

interface GeminiPart {
  text?: string;
  inlineData?: {
    mimeType?: string;
    data?: string;
  };
}

interface GeminiStreamPayload {
  candidates?: Array<{
    finishReason?: string;
    finishMessage?: string;
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

async function base64ToBlob(base64: string, mimeType: string): Promise<Blob> {
  const normalized =
    base64.includes("\n") || base64.includes(" ")
      ? base64.replace(/\s+/g, "")
      : base64;

  const fromBase64 = (
    Uint8Array as unknown as {
      fromBase64?: (b64: string) => Uint8Array<ArrayBuffer>;
    }
  ).fromBase64;
  if (typeof fromBase64 === "function") {
    const bytes = fromBase64(normalized);
    return new Blob([bytes], { type: mimeType });
  }

  if (typeof fetch === "function") {
    try {
      const resp = await fetch(`data:${mimeType};base64,${normalized}`);
      if (resp.ok) {
        return await resp.blob();
      }
    } catch {
      // Fallback below if restricted data URL fetch
    }
  }

  const binary = atob(normalized);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: mimeType });
}

export async function renderDirectorStream(
  req: RenderRequest,
  callbacks: RenderStreamCallbacks = {},
  signal?: AbortSignal
): Promise<RenderResult> {
  const attempt =
    typeof req.attempt === "number" && Number.isFinite(req.attempt) && req.attempt >= 1
      ? Math.round(req.attempt)
      : 1;
  const startMs = Date.now();
  let currentPhase: RenderProgressEvent["phase"] = "uploading";
  let serverElapsedMs = 0;
  let lastRawTotalBytes = 0;
  let streamBaseBytes = 0;

  const acc: {
    inlineData: { mimeType?: string; data: string } | null;
    textHints: string[];
    finishReason?: string;
    blockReason?: string;
    geminiErr: GeminiStreamPayload["error"] | null;
    sseStreamErr: { error: string; upstreamStatus?: number } | null;
    legacyJsonRaw: string | null;
  } = {
    inlineData: null,
    textHints: [],
    geminiErr: null,
    sseStreamErr: null,
    legacyJsonRaw: null,
  };

  const ingestGeminiPayload = (payload: GeminiStreamPayload) => {
    if (payload.error) {
      acc.geminiErr = payload.error;
      return;
    }
    if (payload.promptFeedback?.blockReason) {
      acc.blockReason = payload.promptFeedback.blockReason;
    }
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason) {
      acc.finishReason = candidate.finishReason;
    }
    const parts = candidate?.content?.parts;
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (
        !acc.inlineData &&
        typeof part.inlineData?.data === "string" &&
        part.inlineData.data.length > 0
      ) {
        acc.inlineData = {
          mimeType: part.inlineData.mimeType,
          data: part.inlineData.data,
        };
      } else if (typeof part.text === "string" && part.text.trim()) {
        acc.textHints.push(part.text.trim());
      }
    }
  };

  let dispatchRes: SseDispatchResult;
  try {
    dispatchRes = await postSseStream({
      url: "/api/director/render",
      bodyText: JSON.stringify(req),
      signal,
      onUploadProgress: (loaded, total, done) => {
        callbacks.onUploadProgress?.(loaded, total, done);
        callbacks.onProgress?.({
          phase: done ? "connecting" : "uploading",
          elapsedMs: Date.now() - startMs,
          bytesReceived: 0,
          uploadLoadedBytes: loaded,
          uploadTotalBytes: total,
          attempt,
        });
        if (done) {
          currentPhase = "connecting";
        }
      },
      onRawBytesDelta: (_deltaBytes, totalReceived) => {
        lastRawTotalBytes = totalReceived;
        if (currentPhase === "streaming") {
          callbacks.onProgress?.({
            phase: "streaming",
            elapsedMs: Math.max(serverElapsedMs, Date.now() - startMs),
            bytesReceived: Math.max(0, totalReceived - streamBaseBytes),
            attempt,
          });
        }
      },
      onSseEvent: (event, data) => {
        if (event === "progress") {
          try {
            const p = JSON.parse(data) as Partial<RenderProgressEvent>;
            if (p.phase) {
              if (p.phase === "streaming" && currentPhase !== "streaming") {
                streamBaseBytes = lastRawTotalBytes;
              }
              currentPhase = p.phase;
            }
            if (typeof p.elapsedMs === "number") serverElapsedMs = p.elapsedMs;
            callbacks.onProgress?.({
              phase: currentPhase,
              elapsedMs: Math.max(serverElapsedMs, Date.now() - startMs),
              bytesReceived: typeof p.bytesReceived === "number" ? p.bytesReceived : 0,
              attempt: typeof p.attempt === "number" ? p.attempt : attempt,
            });
          } catch {
            // ignore malformed heartbeat
          }
          return;
        }

        if (event === "error") {
          try {
            const errObj = JSON.parse(data) as {
              error?: string;
              upstreamStatus?: number;
            };
            acc.sseStreamErr = {
              error: errObj.error ?? "冲印服务异常",
              upstreamStatus: errObj.upstreamStatus,
            };
          } catch {
            acc.sseStreamErr = { error: data || "冲印服务异常" };
          }
          return;
        }

        if (event === "done") {
          try {
            const doneObj = JSON.parse(data) as {
              elapsedMs?: number;
              bytesReceived?: number;
            };
            callbacks.onProgress?.({
              phase: "decoding",
              elapsedMs:
                typeof doneObj.elapsedMs === "number"
                  ? doneObj.elapsedMs
                  : Date.now() - startMs,
              bytesReceived:
                typeof doneObj.bytesReceived === "number" ? doneObj.bytesReceived : 0,
              attempt,
            });
          } catch {
            // ignore
          }
          return;
        }

        if (event === "gemini_json" || event === "message") {
          const trimmed = data.trim();
          if (!trimmed || trimmed === "[DONE]") return;
          try {
            const payload = JSON.parse(trimmed) as GeminiStreamPayload;
            ingestGeminiPayload(payload);
          } catch {
            // ignore partial or trailing ping lines
          }
        }
      },
      onNonSseJson: (raw) => {
        acc.legacyJsonRaw = raw;
      },
    });
  } catch (err) {
    if (isUnauthorizedError(err) || isAbortError(err)) {
      throw err;
    }
    if (err instanceof RenderError) {
      throw err;
    }
    if (err instanceof ApiError) {
      throw new RenderError(err.message, {
        status: err.status,
        code: err.code,
        upstreamStatus: err.upstreamStatus,
        retryable: true,
      });
    }
    throw new RenderError(err instanceof Error ? err.message : "网络连接中断", {
      retryable: true,
      code: "NETWORK_ERROR",
    });
  }

  if (acc.legacyJsonRaw !== null) {
    try {
      const payload = JSON.parse(acc.legacyJsonRaw) as GeminiStreamPayload;
      ingestGeminiPayload(payload);
    } catch {
      throw new RenderError("成片数据流解析失败", {
        status: dispatchRes.status,
        code: "INVALID_JSON_STREAM",
        retryable: true,
      });
    } finally {
      acc.legacyJsonRaw = null;
    }
  }

  if (acc.sseStreamErr) {
    throw new RenderError(acc.sseStreamErr.error, {
      status: acc.sseStreamErr.upstreamStatus ?? dispatchRes.status,
      code: "UPSTREAM_HTTP_ERROR",
      upstreamStatus: acc.sseStreamErr.upstreamStatus,
      retryable: true,
    });
  }

  if (acc.geminiErr) {
    throw new RenderError(
      acc.geminiErr.message ?? acc.geminiErr.status ?? "上游生成错误",
      {
        status: acc.geminiErr.code ?? dispatchRes.status,
        code: acc.geminiErr.status ?? "GEMINI_ERROR",
        retryable: true,
      }
    );
  }

  if (!acc.inlineData?.data) {
    const reason = acc.finishReason || acc.blockReason || "NO_IMAGE";
    const textHint = acc.textHints.join(" ").trim();
    throw new RenderError(
      textHint
        ? `未返回成片 (${reason}): ${textHint.slice(0, 120)}`
        : `未返回成片 (${reason})`,
      {
        status: dispatchRes.status,
        code: reason,
        reason,
        retryable: true,
      }
    );
  }

  const mimeType = acc.inlineData.mimeType || "image/jpeg";
  const blob = await base64ToBlob(acc.inlineData.data, mimeType);
  const objectUrl = URL.createObjectURL(blob);

  callbacks.onProgress?.({
    phase: "done",
    elapsedMs: Date.now() - startMs,
    bytesReceived: blob.size,
    attempt,
  });

  const model =
    dispatchRes.headers["x-render-model"] ??
    (req.tier === "1K" ? "gemini-3.1-flash-image" : "gemini-3-pro-image");
  const tier =
    (dispatchRes.headers["x-render-tier"] as RenderTier | undefined) ?? req.tier;
  const aspectRatio =
    (dispatchRes.headers["x-render-aspect"] as AspectRatio | undefined) ??
    req.aspectRatio;

  return {
    objectUrl,
    blob,
    mimeType,
    model,
    tier,
    aspectRatio,
  };
}

export async function renderDirector(
  req: RenderRequest,
  signal?: AbortSignal
): Promise<RenderResult> {
  return renderDirectorStream(req, {}, signal);
}

export async function getRecipes(signal?: AbortSignal): Promise<RecipeRecord[]> {
  const response = await authorizedFetch("/api/recipes", {
    method: "GET",
    signal,
  });

  if (!response.ok) {
    const errPayload = await parseErrorPayload(response);
    throw new ApiError(errPayload?.error ?? `读取配方失败 (${response.status})`, {
      status: response.status,
      code: errPayload?.error,
    });
  }

  const data = (await response.json()) as Partial<RecipesListResponse>;
  if (!data.ok || !Array.isArray(data.recipes)) {
    throw new ApiError("配方列表返回结构异常", { status: response.status });
  }

  return data.recipes;
}

export async function mutateRecipe(
  req: RecipeMutationRequest,
  signal?: AbortSignal
): Promise<RecipeMutationResponse> {
  const response = await authorizedFetch("/api/recipes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(req),
    signal,
  });

  if (!response.ok) {
    const errPayload = await parseErrorPayload(response);
    throw new ApiError(errPayload?.error ?? `更新配方失败 (${response.status})`, {
      status: response.status,
      code: errPayload?.error,
    });
  }

  const data = (await response.json()) as Partial<RecipeMutationResponse>;
  if (!data.ok || !Array.isArray(data.recipes)) {
    throw new ApiError("配方操作返回结构异常", { status: response.status });
  }

  return data as RecipeMutationResponse;
}
