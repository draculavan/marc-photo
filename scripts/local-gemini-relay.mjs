import { createServer } from "node:http";
import { Readable } from "node:stream";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 8788);
const UPSTREAM_ORIGIN = "https://generativelanguage.googleapis.com";

const server = createServer(async (req, res) => {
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
    res.writeHead(upstream.status, outHeaders);

    if (upstream.body) {
      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on("error", () => res.destroy());
      nodeStream.pipe(res);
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
