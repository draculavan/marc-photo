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
  RenderImageInlineEvent,
  RenderImageReadyEvent,
  RenderProgressEvent,
  RenderRequest,
  RenderTier,
  AssetUploadResponse,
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
  return (
    (err instanceof DOMException || err instanceof Error) &&
    err.name === "AbortError"
  );
}

export interface RenderResult {
  objectUrl: string;
  blob: Blob;
  mimeType: string;
  model: string;
  fallbackFrom?: string;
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

const DEFAULT_SSE_IDLE_TIMEOUT_MS = 28_000;
const ASSET_UPLOAD_IDLE_TIMEOUT_MS = 28_000;
const BINARY_CHUNK_IDLE_TIMEOUT_MS = 22_000;
const BINARY_RANGE_THRESHOLD_BYTES = 450 * 1024;
const BINARY_RANGE_CHUNK_BYTES = 512 * 1024;
const BINARY_RANGE_CONCURRENCY = 3;
const MAX_ASSET_CACHE_ENTRIES = 16;

type UploadProgressListener = (
  loadedBytes: number,
  totalBytes: number,
  done: boolean
) => void;

interface AssetCacheEntry {
  assetIdPromise: Promise<string>;
  resolvedAssetId?: string;
  abortController: AbortController;
  activeCallers: number;
  listeners: Set<UploadProgressListener>;
  lastProgress: { loaded: number; total: number; done: boolean };
}

const uploadedAssetCache = new Map<string, AssetCacheEntry>();

function computeAssetFingerprint(base64: string, mimeType: string): string {
  const len = base64.length;
  const head = base64.slice(0, 40);
  const mid = base64.slice(Math.floor(len / 2), Math.floor(len / 2) + 40);
  const tail = base64.slice(Math.max(0, len - 40));
  return `${mimeType}:${len}:${head}:${mid}:${tail}`;
}

export function invalidateUploadedAsset(assetId?: string): void {
  if (!assetId) return;
  for (const [key, entry] of uploadedAssetCache) {
    if (entry.resolvedAssetId === assetId) {
      uploadedAssetCache.delete(key);
    }
  }
}

async function uploadAssetOnce(
  base64: string,
  mimeType: "image/jpeg" | "image/png",
  signal: AbortSignal,
  emitProgress: UploadProgressListener
): Promise<string> {
  const totalBytes = base64.length;
  const passcode = getStoredPasscode().trim();

  if (typeof XMLHttpRequest === "undefined") {
    emitProgress(0, totalBytes, false);
    const reqAc = new AbortController();
    let timedOut = false;
    const onAbort = () => reqAc.abort();
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      reqAc.abort();
    }, ASSET_UPLOAD_IDLE_TIMEOUT_MS);

    try {
      const res = await authorizedFetch("/api/director/asset", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Asset-Mime": mimeType,
        },
        body: base64,
        signal: reqAc.signal,
      });
      emitProgress(totalBytes, totalBytes, true);
      if (!res.ok) {
        const errPayload = await parseErrorPayload(res);
        throw new ApiError(errPayload?.error ?? `底片上传失败 (${res.status})`, {
          status: res.status,
          code: errPayload?.error,
        });
      }
      const parsed = (await res.json()) as Partial<AssetUploadResponse>;
      if (!parsed.ok || typeof parsed.assetId !== "string") {
        throw new ApiError("底片上传响应异常", { status: res.status });
      }
      return parsed.assetId;
    } catch (err) {
      if (timedOut) {
        throw new RenderError("底片上传超时，请重试", {
          retryable: true,
          code: "UPLOAD_TIMEOUT",
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  return await new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdle = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanup = () => {
      clearIdle();
      signal.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        fail(
          new RenderError("底片上传超时，请重试", {
            retryable: true,
            code: "UPLOAD_TIMEOUT",
          })
        );
        xhr.abort();
      }, ASSET_UPLOAD_IDLE_TIMEOUT_MS);
    };

    const onAbort = () => {
      fail(new DOMException("Aborted", "AbortError"));
      xhr.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    xhr.open("POST", "/api/director/asset", true);
    xhr.setRequestHeader("Content-Type", "text/plain; charset=utf-8");
    xhr.setRequestHeader("X-Asset-Mime", mimeType);
    if (passcode) {
      xhr.setRequestHeader(PASSCODE_HEADER, passcode);
    }

    emitProgress(0, totalBytes, false);
    resetIdle();

    xhr.upload.onprogress = (ev) => {
      if (settled) return;
      resetIdle();
      const total = ev.lengthComputable && ev.total > 0 ? ev.total : totalBytes;
      emitProgress(Math.min(total, ev.loaded), total, false);
    };

    xhr.upload.onload = () => {
      if (settled) return;
      resetIdle();
      emitProgress(totalBytes, totalBytes, true);
    };

    xhr.onload = () => {
      if (settled) return;
      if (xhr.status < 200 || xhr.status >= 300) {
        const errPayload = parseErrorJsonText(xhr.responseText || "");
        fail(
          new ApiError(errPayload?.error ?? `底片上传失败 (${xhr.status})`, {
            status: xhr.status,
            code: errPayload?.error,
          })
        );
        return;
      }
      try {
        const parsed = JSON.parse(xhr.responseText || "{}") as Partial<AssetUploadResponse>;
        if (!parsed.ok || typeof parsed.assetId !== "string") {
          fail(new ApiError("底片上传响应异常", { status: xhr.status }));
          return;
        }
        settled = true;
        cleanup();
        resolve(parsed.assetId);
      } catch {
        fail(new ApiError("底片上传响应异常", { status: xhr.status }));
      }
    };

    xhr.onerror = () => {
      fail(new RenderError("底片上传网络中断", { retryable: true, code: "NETWORK_ERROR" }));
    };

    xhr.onabort = () => {
      fail(new DOMException("Aborted", "AbortError"));
    };

    xhr.send(base64);
  });
}

function awaitEntryWithCallerSignal(
  entry: AssetCacheEntry,
  options: {
    signal?: AbortSignal;
    onUploadProgress?: UploadProgressListener;
  }
): Promise<string> {
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (entry.resolvedAssetId) {
    const total = entry.lastProgress.total;
    options.onUploadProgress?.(total, total, true);
    return Promise.resolve(entry.resolvedAssetId);
  }

  return new Promise<string>((resolve, reject) => {
    let done = false;
    entry.activeCallers++;
    const listener = options.onUploadProgress;
    if (listener) {
      entry.listeners.add(listener);
      listener(
        entry.lastProgress.loaded,
        entry.lastProgress.total,
        entry.lastProgress.done
      );
    }

    const detach = () => {
      if (done) return;
      done = true;
      if (listener) {
        entry.listeners.delete(listener);
      }
      options.signal?.removeEventListener("abort", onCallerAbort);
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
    };

    const onCallerAbort = () => {
      detach();
      // Only cancel the shared underlying upload if ZERO active callers remain
      if (entry.activeCallers === 0 && !entry.resolvedAssetId) {
        entry.abortController.abort();
      }
      reject(new DOMException("Aborted", "AbortError"));
    };

    options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    entry.assetIdPromise.then(
      (id) => {
        if (done) return;
        detach();
        resolve(id);
      },
      (err) => {
        if (done) return;
        detach();
        reject(err);
      }
    );
  });
}

export async function ensureUploadedAsset(
  base64: string,
  mimeType: "image/jpeg" | "image/png",
  options: {
    signal?: AbortSignal;
    onUploadProgress?: UploadProgressListener;
  } = {}
): Promise<string> {
  if (options.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const key = computeAssetFingerprint(base64, mimeType);
  const existing = uploadedAssetCache.get(key);
  if (existing && !existing.abortController.signal.aborted) {
    // Refresh LRU order
    uploadedAssetCache.delete(key);
    uploadedAssetCache.set(key, existing);
    return awaitEntryWithCallerSignal(existing, options);
  }

  const uploadAc = new AbortController();
  const listeners = new Set<UploadProgressListener>();
  const lastProgress = { loaded: 0, total: base64.length, done: false };

  const emitProgress: UploadProgressListener = (loaded, total, done) => {
    lastProgress.loaded = loaded;
    lastProgress.total = total;
    lastProgress.done = done;
    for (const fn of listeners) {
      fn(loaded, total, done);
    }
  };

  let entry!: AssetCacheEntry;
  const uploadPromise = (async () => {
    let lastErr: unknown;
    // Allow 1 automatic retry on transient domestic network drop / timeout
    for (let attemptIdx = 0; attemptIdx < 2; attemptIdx++) {
      if (uploadAc.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (attemptIdx > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            uploadAc.signal.removeEventListener("abort", onRetryAbort);
            resolve();
          }, 500);
          const onRetryAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          };
          uploadAc.signal.addEventListener("abort", onRetryAbort, { once: true });
        });
      }
      try {
        const id = await uploadAssetOnce(
          base64,
          mimeType,
          uploadAc.signal,
          emitProgress
        );
        entry.resolvedAssetId = id;
        emitProgress(base64.length, base64.length, true);
        return id;
      } catch (err) {
        lastErr = err;
        const retryable =
          err instanceof RenderError &&
          err.retryable &&
          (err.code === "UPLOAD_TIMEOUT" || err.code === "NETWORK_ERROR");
        if (!retryable || uploadAc.signal.aborted) {
          throw err;
        }
      }
    }
    throw lastErr;
  })();

  // Prevent unhandled rejection when all callers detach before an aborted upload settles
  void uploadPromise.catch(() => {
    if (uploadedAssetCache.get(key) === entry) {
      uploadedAssetCache.delete(key);
    }
  });

  entry = {
    assetIdPromise: uploadPromise,
    abortController: uploadAc,
    activeCallers: 0,
    listeners,
    lastProgress,
  };
  uploadedAssetCache.set(key, entry);
  while (uploadedAssetCache.size > MAX_ASSET_CACHE_ENTRIES) {
    const oldest = uploadedAssetCache.keys().next().value;
    if (!oldest) break;
    uploadedAssetCache.delete(oldest);
  }

  return awaitEntryWithCallerSignal(entry, options);
}

export function preloadUploadedAsset(
  base64: string,
  mimeType: "image/jpeg" | "image/png"
): void {
  void ensureUploadedAsset(base64, mimeType).catch(() => {
    // Non-blocking background warm-up; render call has full fallback if offline
  });
}

function postSseStream(params: {
  url: string;
  bodyText: string;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  onUploadProgress?: (loadedBytes: number, totalBytes: number, done: boolean) => void;
  onSseEvent: (event: string, data: string) => void;
  onRawBytesDelta?: (deltaBytes: number, totalReceivedBytes: number) => void;
  onNonSseJson?: (rawText: string, status: number, headers: Record<string, string>) => void;
}): Promise<SseDispatchResult> {
  const {
    url,
    bodyText,
    signal,
    idleTimeoutMs = DEFAULT_SSE_IDLE_TIMEOUT_MS,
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
      const fetchAc = new AbortController();
      let timedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const clearIdle = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const resetIdle = () => {
        if (idleTimeoutMs <= 0) return;
        clearIdle();
        idleTimer = setTimeout(() => {
          timedOut = true;
          fetchAc.abort();
        }, idleTimeoutMs);
      };
      const onParentAbort = () => fetchAc.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });

      try {
        onUploadProgress?.(0, totalPayloadBytes, false);
        resetIdle();
        const response = await authorizedFetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: bodyText,
          signal: fetchAc.signal,
        });
        resetIdle();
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
            resetIdle();
            let readTimer: ReturnType<typeof setTimeout> | null = null;
            const readRes =
              idleTimeoutMs > 0
                ? await Promise.race([
                    reader.read().then((r) => ({ ...r, idle: false as const })),
                    new Promise<{ done: false; value: undefined; idle: true }>(
                      (resolve) => {
                        readTimer = setTimeout(() => {
                          timedOut = true;
                          fetchAc.abort();
                          void reader.cancel().catch(() => {});
                          resolve({ done: false, value: undefined, idle: true });
                        }, idleTimeoutMs);
                      }
                    ),
                  ])
                : await reader.read().then((r) => ({ ...r, idle: false as const }));
            if (readTimer !== null) clearTimeout(readTimer);
            if (readRes.idle) {
              throw new RenderError("网络连接超时，请重试", {
                retryable: true,
                code: "CLIENT_IDLE_TIMEOUT",
              });
            }
            if (readRes.done) break;
            const value = readRes.value;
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
      } catch (err) {
        if (timedOut) {
          throw new RenderError("网络连接超时，请重试", {
            retryable: true,
            code: "CLIENT_IDLE_TIMEOUT",
          });
        }
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        throw err;
      } finally {
        clearIdle();
        signal?.removeEventListener("abort", onParentAbort);
      }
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
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastUploadLoaded = -1;

    const clearIdle = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanup = () => {
      clearIdle();
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const resetIdle = () => {
      if (idleTimeoutMs <= 0) return;
      clearIdle();
      idleTimer = setTimeout(() => {
        fail(
          new RenderError("网络连接超时，请重试", {
            retryable: true,
            code: "CLIENT_IDLE_TIMEOUT",
          })
        );
        xhr.abort();
      }, idleTimeoutMs);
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
    resetIdle();

    xhr.upload.onprogress = (ev) => {
      if (settled || uploadMarkedDone) return;
      if (ev.loaded > lastUploadLoaded) {
        lastUploadLoaded = ev.loaded;
        resetIdle();
      }
      const total = ev.lengthComputable && ev.total > 0 ? ev.total : totalPayloadBytes;
      const loaded = Math.min(total, ev.loaded);
      onUploadProgress?.(loaded, total, false);
    };

    xhr.upload.onload = () => {
      if (settled || uploadMarkedDone) return;
      uploadMarkedDone = true;
      resetIdle();
      onUploadProgress?.(totalPayloadBytes, totalPayloadBytes, true);
    };

    xhr.onprogress = () => {
      if (settled) return;
      resetIdle();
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

async function fetchBinaryChunkWithRetry(params: {
  url: string;
  range?: { start: number; end: number };
  expectedTotalBytes?: number;
  signal?: AbortSignal;
  maxRetries: number;
  onChunkDelta?: (deltaBytes: number) => void;
}): Promise<{ bytes: Uint8Array; fullBodyReturned: boolean }> {
  const { url, range, expectedTotalBytes, signal, maxRetries, onChunkDelta } = params;
  let lastErr: unknown = null;

  for (let attemptIdx = 0; attemptIdx <= maxRetries; attemptIdx++) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (attemptIdx > 0) {
      const backoffMs = Math.min(1800, 350 * attemptIdx);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onWaitAbort);
          resolve();
        }, backoffMs);
        const onWaitAbort = () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onWaitAbort, { once: true });
      });
    }

    const chunkAc = new AbortController();
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let reportedBytes = 0;

    const clearIdle = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        timedOut = true;
        chunkAc.abort();
      }, BINARY_CHUNK_IDLE_TIMEOUT_MS);
    };
    const onParentAbort = () => {
      chunkAc.abort();
    };
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      resetIdle();
      const headers: Record<string, string> = {};
      if (range) {
        headers.Range = `bytes=${range.start}-${range.end}`;
      }
      const response = await authorizedFetch(url, {
        method: "GET",
        headers,
        signal: chunkAc.signal,
      });

      if (response.status === 404) {
        throw new RenderError("成片缓存已过期，请重试", {
          status: 404,
          code: "RESULT_NOT_FOUND",
          retryable: true,
        });
      }

      if (!response.ok) {
        throw new RenderError(`下载成片失败 (${response.status})`, {
          status: response.status,
          code: "RESULT_HTTP_ERROR",
          retryable: true,
        });
      }

      const fullBodyReturned = Boolean(range) && response.status === 200;

      if (!response.body) {
        const buf = new Uint8Array(await response.arrayBuffer());
        reportedBytes += buf.byteLength;
        onChunkDelta?.(buf.byteLength);
        if (range && !fullBodyReturned) {
          const expectedLen = range.end - range.start + 1;
          if (buf.byteLength !== expectedLen) {
            throw new RenderError("成片分片不完整，正在重试", {
              code: "INCOMPLETE_RANGE_CHUNK",
              retryable: true,
            });
          }
        } else if (
          expectedTotalBytes &&
          expectedTotalBytes > 0 &&
          buf.byteLength !== expectedTotalBytes
        ) {
          throw new RenderError("成片下载不完整，正在重试", {
            code: "INCOMPLETE_BINARY_BODY",
            retryable: true,
          });
        }
        return { bytes: buf, fullBodyReturned };
      }

      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let totalLen = 0;
      try {
        while (true) {
          resetIdle();
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parts.push(value);
            totalLen += value.byteLength;
            reportedBytes += value.byteLength;
            onChunkDelta?.(value.byteLength);
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      const out = new Uint8Array(totalLen);
      let offset = 0;
      for (const p of parts) {
        out.set(p, offset);
        offset += p.byteLength;
      }

      if (range && !fullBodyReturned) {
        const expectedLen = range.end - range.start + 1;
        if (out.byteLength !== expectedLen) {
          throw new RenderError("成片分片不完整，正在重试", {
            code: "INCOMPLETE_RANGE_CHUNK",
            retryable: true,
          });
        }
      } else if (expectedTotalBytes && expectedTotalBytes > 0 && out.byteLength !== expectedTotalBytes) {
        throw new RenderError("成片下载不完整，正在重试", {
          code: "INCOMPLETE_BINARY_BODY",
          retryable: true,
        });
      }

      return { bytes: out, fullBodyReturned };
    } catch (err) {
      if (reportedBytes > 0) {
        onChunkDelta?.(-reportedBytes);
      }
      if (signal?.aborted || isUnauthorizedError(err)) {
        throw signal?.aborted ? new DOMException("Aborted", "AbortError") : err;
      }
      if (err instanceof RenderError && err.code === "RESULT_NOT_FOUND") {
        throw err;
      }
      lastErr = timedOut
        ? new RenderError("成片下载超时，正在重试", {
            code: "DOWNLOAD_TIMEOUT",
            retryable: true,
          })
        : err;
    } finally {
      clearIdle();
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  if (lastErr instanceof RenderError) {
    throw lastErr;
  }
  throw new RenderError(
    lastErr instanceof Error ? lastErr.message : "成片下载中断",
    { retryable: true, code: "DOWNLOAD_FAILED" }
  );
}

async function fetchBinaryResultBlob(params: {
  resultId: string;
  mimeType: string;
  totalBytes: number;
  signal?: AbortSignal;
  onBytesReceived?: (bytesReceived: number) => void;
}): Promise<Blob> {
  const { resultId, mimeType, totalBytes, signal, onBytesReceived } = params;
  const url = `/api/director/result/${encodeURIComponent(resultId)}`;
  let downloadedBytes = 0;

  const trackDelta = (delta: number) => {
    downloadedBytes = Math.max(0, downloadedBytes + delta);
    onBytesReceived?.(downloadedBytes);
  };

  if (totalBytes <= BINARY_RANGE_THRESHOLD_BYTES) {
    const res = await fetchBinaryChunkWithRetry({
      url,
      expectedTotalBytes: totalBytes,
      signal,
      maxRetries: 3,
      onChunkDelta: trackDelta,
    });
    return new Blob([res.bytes as BlobPart], { type: mimeType });
  }

  // Large 2K / 4K binary JPEG: download in parallel 512 KB HTTP Range chunks
  // so per-request Worker CPU stays < 1.1 ms and stalled China->CF TCP streams auto-recover per chunk!
  const ranges: Array<{ index: number; start: number; end: number }> = [];
  let offset = 0;
  let idx = 0;
  while (offset < totalBytes) {
    const end = Math.min(totalBytes - 1, offset + BINARY_RANGE_CHUNK_BYTES - 1);
    ranges.push({ index: idx++, start: offset, end });
    offset = end + 1;
  }

  const buffers = new Array<Uint8Array>(ranges.length);
  let fullOverride: Uint8Array | null = null;
  let fatalError: unknown = null;
  let nextCursor = 0;

  const groupAc = new AbortController();
  const onOuterAbort = () => groupAc.abort();
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  signal?.addEventListener("abort", onOuterAbort, { once: true });

  const workerCount = Math.min(BINARY_RANGE_CONCURRENCY, ranges.length);
  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!fullOverride && !fatalError && !groupAc.signal.aborted) {
          const myIdx = nextCursor++;
          if (myIdx >= ranges.length) return;
          const r = ranges[myIdx];
          try {
            const res = await fetchBinaryChunkWithRetry({
              url,
              range: { start: r.start, end: r.end },
              expectedTotalBytes: totalBytes,
              signal: groupAc.signal,
              maxRetries: 4,
              onChunkDelta: trackDelta,
            });
            if (res.fullBodyReturned) {
              fullOverride = res.bytes;
              groupAc.abort();
              return;
            }
            buffers[r.index] = res.bytes;
          } catch (err) {
            if (fullOverride) {
              // Sibling already completed with full 200 body
              return;
            }
            if (!fatalError) {
              fatalError = err;
              groupAc.abort();
            }
            return;
          }
        }
      })
    );
  } finally {
    signal?.removeEventListener("abort", onOuterAbort);
  }

  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (fullOverride) {
    return new Blob([fullOverride as BlobPart], { type: mimeType });
  }
  if (fatalError) {
    throw fatalError;
  }
  return new Blob(buffers as BlobPart[], { type: mimeType });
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
  let resolvedModel: string | undefined;
  let resolvedFallbackFrom: string | undefined;
  let resolvedFallbackReason: string | undefined;

  // Prefer binary_result delivery by default (strips 52-75% thoughtSignature + binary Range JPEG!)
  const wireReq: RenderRequest = {
    ...req,
    delivery: req.delivery ?? "binary_result",
  };
  if (wireReq.image1AssetId) {
    delete wireReq.image1Base64;
  }
  if (wireReq.image2AssetId) {
    delete wireReq.image2Base64;
  }

  const acc: {
    imageReady: RenderImageReadyEvent | null;
    imageInline: RenderImageInlineEvent | null;
    inlineData: { mimeType?: string; data: string } | null;
    textHints: string[];
    finishReason?: string;
    blockReason?: string;
    geminiErr: GeminiStreamPayload["error"] | null;
    sseStreamErr: { error: string; upstreamStatus?: number } | null;
    legacyJsonRaw: string | null;
  } = {
    imageReady: null,
    imageInline: null,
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
      bodyText: JSON.stringify(wireReq),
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
        if (currentPhase === "streaming" && !acc.imageReady && wireReq.delivery !== "binary_result") {
          callbacks.onProgress?.({
            phase: "streaming",
            elapsedMs: Math.max(serverElapsedMs, Date.now() - startMs),
            bytesReceived: Math.max(0, totalReceived - streamBaseBytes),
            attempt,
            model: resolvedModel,
            fallbackFrom: resolvedFallbackFrom,
            fallbackReason: resolvedFallbackReason,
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
            if (typeof p.model === "string" && p.model) resolvedModel = p.model;
            if (typeof p.fallbackFrom === "string" && p.fallbackFrom) {
              resolvedFallbackFrom = p.fallbackFrom;
            }
            if (typeof p.fallbackReason === "string" && p.fallbackReason) {
              resolvedFallbackReason = p.fallbackReason;
            }
            callbacks.onProgress?.({
              phase: currentPhase,
              elapsedMs: Math.max(serverElapsedMs, Date.now() - startMs),
              bytesReceived:
                wireReq.delivery === "binary_result"
                  ? 0
                  : typeof p.bytesReceived === "number"
                    ? p.bytesReceived
                    : 0,
              attempt: typeof p.attempt === "number" ? p.attempt : attempt,
              model: resolvedModel,
              fallbackFrom: resolvedFallbackFrom,
              fallbackReason: resolvedFallbackReason,
            });
          } catch {
            // ignore malformed heartbeat
          }
          return;
        }

        if (event === "image_inline") {
          try {
            const inlineEvt = JSON.parse(data) as RenderImageInlineEvent;
            if (inlineEvt.ok && typeof inlineEvt.base64 === "string" && inlineEvt.base64.length > 0) {
              acc.imageInline = inlineEvt;
              if (inlineEvt.model) resolvedModel = inlineEvt.model;
              if (inlineEvt.fallbackFrom) resolvedFallbackFrom = inlineEvt.fallbackFrom;
              if (inlineEvt.fallbackReason) resolvedFallbackReason = inlineEvt.fallbackReason;
              currentPhase = "decoding";
              callbacks.onProgress?.({
                phase: "decoding",
                elapsedMs: Math.max(inlineEvt.elapsedMs || 0, Date.now() - startMs),
                bytesReceived: inlineEvt.bytes || 0,
                attempt,
                model: resolvedModel,
                fallbackFrom: resolvedFallbackFrom,
                fallbackReason: resolvedFallbackReason,
              });
            }
          } catch {
            // ignore malformed image_inline
          }
          return;
        }

        if (event === "image_ready") {
          try {
            const ready = JSON.parse(data) as RenderImageReadyEvent;
            if (ready.ok && typeof ready.resultId === "string" && ready.bytes > 0) {
              acc.imageReady = ready;
              if (ready.model) resolvedModel = ready.model;
              if (ready.fallbackFrom) resolvedFallbackFrom = ready.fallbackFrom;
              if (ready.fallbackReason) resolvedFallbackReason = ready.fallbackReason;
              currentPhase = "streaming";
              callbacks.onProgress?.({
                phase: "streaming",
                elapsedMs: Math.max(ready.elapsedMs || 0, Date.now() - startMs),
                bytesReceived: 0,
                attempt,
                model: resolvedModel,
                fallbackFrom: resolvedFallbackFrom,
                fallbackReason: resolvedFallbackReason,
              });
            }
          } catch {
            // ignore malformed image_ready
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
              model?: string;
              fallbackFrom?: string;
              fallbackReason?: string;
            };
            if (typeof doneObj.model === "string" && doneObj.model) {
              resolvedModel = doneObj.model;
            }
            if (typeof doneObj.fallbackFrom === "string" && doneObj.fallbackFrom) {
              resolvedFallbackFrom = doneObj.fallbackFrom;
            }
            if (typeof doneObj.fallbackReason === "string" && doneObj.fallbackReason) {
              resolvedFallbackReason = doneObj.fallbackReason;
            }
            if (!acc.imageReady) {
              callbacks.onProgress?.({
                phase: "decoding",
                elapsedMs:
                  typeof doneObj.elapsedMs === "number"
                    ? doneObj.elapsedMs
                    : Date.now() - startMs,
                bytesReceived:
                  typeof doneObj.bytesReceived === "number" ? doneObj.bytesReceived : 0,
                attempt,
                model: resolvedModel,
                fallbackFrom: resolvedFallbackFrom,
                fallbackReason: resolvedFallbackReason,
              });
            }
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
    // Auto-recover transparently if cached DO asset expired (404 ASSET_NOT_FOUND)
    if (
      err instanceof ApiError &&
      err.status === 404 &&
      err.code === "ASSET_NOT_FOUND" &&
      (req.image1AssetId || req.image2AssetId) &&
      req.image1Base64
    ) {
      invalidateUploadedAsset(req.image1AssetId);
      invalidateUploadedAsset(req.image2AssetId);
      const fallbackReq: RenderRequest = {
        ...req,
        image1AssetId: undefined,
        image2AssetId: undefined,
      };
      return renderDirectorStream(fallbackReq, callbacks, signal);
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

  let mimeType: string;
  let blob: Blob;

  if (acc.imageInline) {
    mimeType = acc.imageInline.mimeType || "image/jpeg";
    blob = await base64ToBlob(acc.imageInline.base64, mimeType);
  } else if (acc.imageReady) {
    const ready = acc.imageReady;
    mimeType = ready.mimeType || "image/jpeg";
    blob = await fetchBinaryResultBlob({
      resultId: ready.resultId,
      mimeType,
      totalBytes: ready.bytes,
      signal,
      onBytesReceived: (bytesReceived) => {
        callbacks.onProgress?.({
          phase: "streaming",
          elapsedMs: Date.now() - startMs,
          bytesReceived,
          attempt,
          model: resolvedModel,
          fallbackFrom: resolvedFallbackFrom,
          fallbackReason: resolvedFallbackReason,
        });
      },
    });
  } else if (acc.inlineData?.data) {
    mimeType = acc.inlineData.mimeType || "image/jpeg";
    blob = await base64ToBlob(acc.inlineData.data, mimeType);
  } else {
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

  const objectUrl = URL.createObjectURL(blob);

  const model =
    resolvedModel ??
    dispatchRes.headers["x-render-model"] ??
    "gemini-nano-banana-3";
  const fallbackFrom =
    resolvedFallbackFrom ?? dispatchRes.headers["x-render-fallback-from"];
  const tier =
    (dispatchRes.headers["x-render-tier"] as RenderTier | undefined) ?? req.tier;
  const aspectRatio =
    (dispatchRes.headers["x-render-aspect"] as AspectRatio | undefined) ??
    req.aspectRatio;

  callbacks.onProgress?.({
    phase: "done",
    elapsedMs: Date.now() - startMs,
    bytesReceived: blob.size,
    attempt,
    model,
    fallbackFrom,
    fallbackReason: resolvedFallbackReason,
  });

  return {
    objectUrl,
    blob,
    mimeType,
    model,
    ...(fallbackFrom ? { fallbackFrom } : {}),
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
