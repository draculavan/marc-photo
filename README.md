# Marc Photo (Personal Pocket Darkroom PWA · v1.2.1)

> **Personal craft note:** I built this for my own iPhone photography workflow so I would not have to fiddle with parameter sliders or chat boxes on a small screen. This repository is **not** a commercial product or hosted service, and I have no public roadmap for it. The full stack is shared as-is under MIT in case any piece of the plumbing helps someone building something similar.

## What It Does

A mobile-first darkroom PWA backed by Cloudflare Workers, Durable Objects, Cloudflare Pages Service Bindings, and the Google Gemini Image API:

- **Analog darkroom light-table UI & instant open (`v1.2.0`):** Neutral matte light-table surface (no camera-back viewfinder or shutter metaphors, no sliders, no chat boxes), passcode-free instant entry, a filmstrip archive tray, a backlit contact-sheet bed, a brass wipe comparator for master inspection, and universal top-left `< Back` navigation across every view.
- **Zero-slider 2x2 blind contact sheet:** Import a photo (`.HEIC` / `.JPG`) onto the light table without auto-running anything. Tap once to sample 1K variations side by side on the backlit sheet, or load dual-image (`Image 2`) reference grading and surgical direct edits.
- **Nano Banana 3 + mid-stream stall auto-fallback (`v1.2.0` -> `v1.2.1`):** Orchestrated by `gemini-3.5-flash` (`thinkingBudget: 0` + SSE) to eliminate silent reasoning stalls, defaulting every tier (`1K`/`2K`/`4K`) to `gemini-nano-banana-3` with automatic fallback on `HTTP 503/429` or mid-stream stalls (`TIMEOUT`) to `gemini-nano-banana-2.1` (`1K`) and `gemini-3-pro-image` (`2K`/`4K`).
- **Weak-network streaming & resumable binary pipeline (`v1.2.1`):** Pre-uploads source frames once via `POST /api/director/asset` into a West-US Durable Object RAM/SQLite cache (`assetId`, eliminating duplicate contact-sheet uploads), strips 52%–75% redundant `thoughtSignature` bloat from Gemini SSE streams (`worker/stream-extract.ts`), edge-compresses `1K` proofs through Cloudflare `env.IMAGES` (`0ms` Worker CPU, ~40–85 KB inline), persists zero-decode `2K`/`4K` masters in 512 KB blocks inside Durable Object SQLite for 3-way parallel resumable `Range 206` downloads, and maintains continuous 1s SSE heartbeats with hard idle/total stall deadlines.
- **Strict mother-frame (`Image 1`) re-sourcing:** Streams a dedicated `1024px` lightweight proof payload for fast `1K` contact-sheet sampling, while every `2K`/`4K` render, saved KV recipe (`★` one-step `2K`), dual-image transfer, and surgical edit compiles back against the full `2048px` `Image 1` mother buffer in a single pass instead of stacking generative passes on top of a degraded `1K` preview.
- **West-US Durable Object + Pages Service Binding:** Routes Gemini API calls through a Cloudflare Durable Object pinned with `locationHint: "wnam"` to avoid edge region blocks and pairs it with a Cloudflare Pages `BACKEND` Service Binding (`scripts/deploy-pages-edge.mjs`) to prevent cross-service Error `1042`.
- **Client-side EXIF weld-back & iOS Photos timeline:** Source photos stay local in `IndexedDB` (rolling 20 rolls) while saved recipes sync via Cloudflare KV. Exported frames use `exifr` + `piexifjs` in the browser to weld original capture timestamp, timezone, lens metadata, and forced `Orientation = 1` back onto the JPEG, then drop directly into the native iOS Photos timeline via `navigator.share({ files })` (without `title`/`text`/`url`).

## Self-Hosting (Bring Your Own Cloudflare + Gemini Key)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.dev.vars.example` to `.dev.vars` and fill in your own `GEMINI_API_KEY` (and optional `DARKROOM_PASSCODE` to scope the KV recipe namespace; startup passcode gating was removed in `v1.2.0`).
3. Create a Cloudflare KV namespace for saved recipes, replace `YOUR_RECIPES_KV_NAMESPACE_ID` in `wrangler.jsonc`, and keep the Cloudflare `IMAGES` binding enabled for edge `1K` proof compression.
4. Run checks and local dev:
   ```bash
   npm run typecheck
   npm test
   npm run dev
   ```
5. Deploy Worker + Cloudflare Pages Service Binding entry to your own Cloudflare account:
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   # Optional (only needed to override the default KV recipe namespace):
   # npx wrangler secret put DARKROOM_PASSCODE
   npm run deploy
   ```

## License

MIT
