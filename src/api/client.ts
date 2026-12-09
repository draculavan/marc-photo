import type {
  ApiErrorResponse,
  AspectRatio,
  AuthVerifyResponse,
  PlanRequest,
  PlanResponse,
  RecipeMutationRequest,
  RecipeMutationResponse,
  RecipeRecord,
  RecipesListResponse,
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

async function parseErrorPayload(response: Response): Promise<ApiErrorResponse | null> {
  try {
    const text = await response.text();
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

export async function planDirector(
  req: PlanRequest,
  signal?: AbortSignal
): Promise<PlanResponse> {
  const response = await authorizedFetch("/api/director/plan", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(req),
    signal,
  });

  if (!response.ok) {
    const errPayload = await parseErrorPayload(response);
    throw new ApiError(errPayload?.error ?? `导演规划失败 (${response.status})`, {
      status: response.status,
      code: errPayload?.error,
      upstreamStatus: errPayload?.upstreamStatus,
    });
  }

  const data = (await response.json()) as Partial<PlanResponse>;
  if (!data.ok || !Array.isArray(data.proposals)) {
    throw new ApiError("导演规划返回结构异常", { status: response.status });
  }

  return data as PlanResponse;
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

async function readStreamText(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) {
      chunks.push(tail);
    }
    const result = chunks.join("");
    chunks.length = 0;
    return result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Already released
    }
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const normalized = base64.includes("\n") || base64.includes(" ")
    ? base64.replace(/\s+/g, "")
    : base64;
  const binary = atob(normalized);
  const length = binary.length;
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

export async function renderDirector(
  req: RenderRequest,
  signal?: AbortSignal
): Promise<RenderResult> {
  let response: Response;
  try {
    response = await authorizedFetch("/api/director/render", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
      signal,
    });
  } catch (err) {
    if (isUnauthorizedError(err) || isAbortError(err)) {
      throw err;
    }
    throw new RenderError(
      err instanceof Error ? err.message : "网络连接中断",
      { retryable: true, code: "NETWORK_ERROR" }
    );
  }

  if (!response.ok) {
    const errPayload = await parseErrorPayload(response);
    throw new RenderError(
      errPayload?.error ?? `冲印服务异常 (${response.status})`,
      {
        status: response.status,
        code: errPayload?.error ?? "UPSTREAM_HTTP_ERROR",
        upstreamStatus: errPayload?.upstreamStatus,
        retryable: true,
      }
    );
  }

  if (!response.body) {
    throw new RenderError("冲印返回空数据流", {
      status: response.status,
      code: "EMPTY_STREAM",
      retryable: true,
    });
  }

  let rawText: string;
  try {
    rawText = await readStreamText(response.body, signal);
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    throw new RenderError(
      err instanceof Error ? err.message : "流式读取成片失败",
      {
        status: response.status,
        code: "STREAM_READ_ERROR",
        retryable: true,
      }
    );
  }

  let payload: GeminiStreamPayload;
  try {
    payload = JSON.parse(rawText) as GeminiStreamPayload;
  } catch {
    throw new RenderError("成片数据流解析失败", {
      status: response.status,
      code: "INVALID_JSON_STREAM",
      retryable: true,
    });
  } finally {
    rawText = "";
  }

  if (payload.error) {
    throw new RenderError(
      payload.error.message ?? payload.error.status ?? "上游生成错误",
      {
        status: payload.error.code ?? response.status,
        code: payload.error.status ?? "GEMINI_ERROR",
        retryable: true,
      }
    );
  }

  const candidate = payload.candidates?.[0];
  const inlineData = candidate?.content?.parts?.find(
    (p) => typeof p.inlineData?.data === "string" && p.inlineData.data.length > 0
  )?.inlineData;

  if (!inlineData?.data) {
    const blockReason = payload.promptFeedback?.blockReason;
    const finishReason = candidate?.finishReason;
    const reason = finishReason || blockReason || "NO_IMAGE";
    const textHint = candidate?.content?.parts
      ?.filter((p) => typeof p.text === "string")
      .map((p) => p.text)
      .join(" ")
      .trim();

    throw new RenderError(
      textHint ? `未返回成片 (${reason}): ${textHint.slice(0, 120)}` : `未返回成片 (${reason})`,
      {
        status: response.status,
        code: reason,
        reason,
        retryable: true,
      }
    );
  }

  const mimeType = inlineData.mimeType || "image/jpeg";
  const blob = base64ToBlob(inlineData.data, mimeType);
  const objectUrl = URL.createObjectURL(blob);

  const model =
    response.headers.get("X-Render-Model") ??
    (req.tier === "1K" ? "gemini-3.1-flash-image" : "gemini-3-pro-image");
  const tier =
    (response.headers.get("X-Render-Tier") as RenderTier | null) ?? req.tier;
  const aspectRatio =
    (response.headers.get("X-Render-Aspect") as AspectRatio | null) ??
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
