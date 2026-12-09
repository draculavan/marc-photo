import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const srcDist = path.join(repoRoot, "dist");
const edgeDir = path.join(repoRoot, "pages-edge");
const edgeDist = path.join(edgeDir, "dist");

rmSync(edgeDir, { recursive: true, force: true });
mkdirSync(edgeDist, { recursive: true });
cpSync(srcDist, edgeDist, { recursive: true });

writeFileSync(
  path.join(edgeDir, "wrangler.jsonc"),
  JSON.stringify(
    {
      name: "marc-photo",
      compatibility_date: "2026-03-01",
      pages_build_output_dir: "./dist",
      services: [{ binding: "BACKEND", service: "marc-photo" }],
    },
    null,
    2,
  ) + "\n",
  "utf-8",
);

writeFileSync(
  path.join(edgeDist, "_worker.js"),
  `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return env.BACKEND.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
`,
  "utf-8",
);

console.log("[deploy-pages-edge] prepared pages-edge/dist + _worker.js with BACKEND service binding.");
