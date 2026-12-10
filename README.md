# Marc Photo (Personal Pocket Darkroom PWA · v1.1.0)

> **Personal craft note:** I built this for my own iPhone photography workflow so I would not have to fiddle with parameter sliders or chat boxes on a small screen. This repository is **not** a commercial product or hosted service, and I have no public roadmap for it. The full stack is shared as-is under MIT in case any piece of the plumbing helps someone building something similar.

## What It Does

A mobile-first darkroom PWA backed by Cloudflare Workers, Durable Objects, Cloudflare Pages Service Bindings, and the Google Gemini Image API:

- **Leica M-series machined optical camera-back UI (`v1.1.0`):** Matte anodized surfaces (`#09090B` / `#161619`), calibrated brass scale typography (`#E8AD42`), recessed ruby shutter trigger (`#D9231A`), and tactile mode/resolution toggles (`Wild Dice`, `2K·4K`) — zero sliders and zero chat boxes.
- **Zero-slider 2x2 blind contact sheet:** Import a photo (`.HEIC` / `.JPG`) onto the viewfinder without auto-running anything. Tap once to sample four 1K variations (`00 RAW` + three orthogonal six-axis looks) side by side on a neutral matte light table, or load dual-image (`Image 2`) reference grading and surgical direct edits.
- **3× faster SSE streaming & anti-blackbox OLED telemetry (`v1.1.0`):** Sets `thinkingConfig: { thinkingBudget: 0 }` on `gemini-3.5-flash` to eliminate silent reasoning stalls, dispatches `0ms` preliminary six-axis seed labels immediately, and races each 1K contact-sheet tile in parallel over `:streamGenerateContent?alt=sse` with live upload byte telemetry, Durable Object phase heartbeats (`phase` / `elapsedMs` / `bytesReceived` / `attempt`), and instant `AbortController` cancel.
- **Dual-tier payload pipeline with strict mother-frame (`Image 1`) re-sourcing:** Streams a dedicated `1024px` lightweight proof payload for fast `V2` 1K contact-sheet sampling, while every `2K`/`4K` render, saved KV recipe (`★` one-step `2K`), dual-image transfer, and surgical edit compiles back against the full `2048px` `Image 1` mother buffer in a single pass instead of stacking generative passes on top of a degraded 1K preview.
- **Zero-copy West-US Durable Object + Pages Service Binding:** Routes Gemini API calls through a Cloudflare Durable Object pinned with `locationHint: "wnam"` to bypass edge region blocks and streams raw payloads straight to the browser without calling `resp.json()` inside the Worker (avoiding the 10ms Worker CPU ceiling on large 4K Base64 payloads), paired with a Cloudflare Pages `BACKEND` Service Binding (`scripts/deploy-pages-edge.mjs`) avoiding cross-service Error `1042`.
- **Client-side EXIF weld-back & iOS Photos timeline:** Source photos stay local in `IndexedDB` (rolling 20 rolls) while recipes sync via Cloudflare KV. Exported frames use `exifr` + `piexifjs` in the browser to weld original capture timestamp, timezone, lens metadata, and forced `Orientation = 1` back onto the JPEG, then drop directly into the native iOS Photos timeline via `navigator.share({ files })` (without `title`/`text`/`url`).

## Self-Hosting (Bring Your Own Cloudflare + Gemini Key)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.dev.vars.example` to `.dev.vars` and fill in your own `GEMINI_API_KEY` and `DARKROOM_PASSCODE`.
3. Create a Cloudflare KV namespace for saved recipes and replace `YOUR_RECIPES_KV_NAMESPACE_ID` in `wrangler.jsonc`.
4. Run checks and local dev:
   ```bash
   npm run typecheck
   npm test
   npm run dev
   ```
5. Deploy Worker + Cloudflare Pages Service Binding entry to your own Cloudflare account:
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put DARKROOM_PASSCODE
   npm run deploy
   ```

## License

MIT
