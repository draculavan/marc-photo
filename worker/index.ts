import type { ApiErrorResponse, AuthVerifyResponse } from "../shared/contracts.ts";
import { GeminiProxyDO, type WorkerEnv } from "./proxy-do.ts";
import { handleRecipesRequest } from "./recipes.ts";

export { GeminiProxyDO };
export type { WorkerEnv };

const DO_INSTANCE_NAME = "wnam-anchor-v1";

function jsonResponse<T>(payload: T, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function getWnamProxyStub(env: WorkerEnv): DurableObjectStub {
  const id = env.GEMINI_PROXY.idFromName(DO_INSTANCE_NAME);
  return env.GEMINI_PROXY.get(id, { locationHint: "wnam" });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      if (url.pathname === "/api/auth/verify") {
        if (request.method !== "POST") {
          const err: ApiErrorResponse = { ok: false, error: "METHOD_NOT_ALLOWED" };
          return jsonResponse(err, 405);
        }
        const okRes: AuthVerifyResponse = { ok: true };
        return jsonResponse(okRes, 200);
      }

      if (url.pathname === "/api/recipes") {
        return handleRecipesRequest(request, env);
      }

      if (url.pathname === "/api/director/asset") {
        if (request.method !== "POST") {
          const err: ApiErrorResponse = { ok: false, error: "METHOD_NOT_ALLOWED" };
          return jsonResponse(err, 405);
        }
        const stub = getWnamProxyStub(env);
        const doUrl = new URL("https://gemini-proxy.internal/asset");
        doUrl.search = url.search;
        return stub.fetch(new Request(doUrl.toString(), request));
      }

      if (url.pathname.startsWith("/api/director/result/")) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          const err: ApiErrorResponse = { ok: false, error: "METHOD_NOT_ALLOWED" };
          return jsonResponse(err, 405);
        }
        const stub = getWnamProxyStub(env);
        const resultId = url.pathname.slice("/api/director/result/".length);
        const doUrl = new URL(
          `https://gemini-proxy.internal/result/${resultId}`,
        );
        doUrl.search = url.search;
        return stub.fetch(new Request(doUrl.toString(), request));
      }

      if (url.pathname === "/api/director/plan") {
        if (request.method !== "POST") {
          const err: ApiErrorResponse = { ok: false, error: "METHOD_NOT_ALLOWED" };
          return jsonResponse(err, 405);
        }
        const stub = getWnamProxyStub(env);
        const doUrl = new URL("https://gemini-proxy.internal/plan");
        doUrl.search = url.search;
        return stub.fetch(new Request(doUrl.toString(), request));
      }

      if (url.pathname === "/api/director/render") {
        if (request.method !== "POST") {
          const err: ApiErrorResponse = { ok: false, error: "METHOD_NOT_ALLOWED" };
          return jsonResponse(err, 405);
        }
        const stub = getWnamProxyStub(env);
        const doUrl = new URL("https://gemini-proxy.internal/render");
        doUrl.search = url.search;
        return stub.fetch(new Request(doUrl.toString(), request));
      }

      // Guard: unknown /api/* routes MUST never fall through to static ASSETS
      const notFound: ApiErrorResponse = { ok: false, error: "NOT_FOUND" };
      return jsonResponse(notFound, 404);
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<WorkerEnv>;
