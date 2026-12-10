import { createServer } from "node:http";
import { Readable } from "node:stream";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 8788);
const UPSTREAM_ORIGIN = "https://generativelanguage.googleapis.com";

const server = createServer(async (req, res) => {
  res.socket?.setNoDelay(true);
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const targetUrl = new URL(req.url || "/", UPSTREAM_ORIGIN);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "content-length" || lower === "transfer-encoding") continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? "half" : undefined,
      signal: ac.signal,
    });

    const outHeaders = {};
    const contentType = upstream.headers.get("content-type");
    if (contentType) outHeaders["Content-Type"] = contentType;
    if (contentType && contentType.includes("text/event-stream")) {
      outHeaders["Cache-Control"] = "no-cache, no-store";
      outHeaders["X-Accel-Buffering"] = "no";
    }
    res.writeHead(upstream.status, outHeaders);
    res.flushHeaders?.();

    if (upstream.body) {
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0 && !res.destroyed) {
            const ok = res.write(value);
            if (!ok) {
              await new Promise((resolve) => res.once("drain", resolve));
            }
          }
        }
      } catch (streamErr) {
        if (!ac.signal.aborted) {
          res.destroy(streamErr instanceof Error ? streamErr : undefined);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }
    } else {
      res.end();
    }
  } catch (err) {
    if (ac.signal.aborted) return;
    const msg = err instanceof Error ? err.message : "Relay upstream error";
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ ok: false, error: msg }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[local-gemini-relay] listening on http://${HOST}:${PORT} -> ${UPSTREAM_ORIGIN}`);
});
