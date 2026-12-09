# Marc Photo (Personal Pocket Darkroom PWA)

> **Personal craft note:** I built this for my own iPhone photography workflow so I would not have to fiddle with parameter sliders or chat boxes on a small screen. This repository is **not** a commercial product or hosted service, and I have no public roadmap for it. The full stack is shared as-is under MIT in case any piece of the plumbing helps someone building something similar.

## What It Does

A mobile-first darkroom PWA backed by Cloudflare Workers, Durable Objects, and the Google Gemini Image API:

- **Zero-slider 2x2 contact sheet:** Import a photo (`.HEIC` / `.JPG`) without auto-running anything. Tap once to sample four 1K variations (`00 RAW` + three orthogonal six-axis looks) side by side on a neutral `#0B0B0C` matte surface.
- **Strict mother-frame (`Image 1`) re-sourcing:** Every follow-up tweak or saved recipe compiles all instructions back against the original `Image 1` source buffer in a single 2K/4K pass instead of stacking generative passes on top of a degraded 1K preview.
- **Zero-copy West-US Durable Object streaming:** Routes Gemini API calls through a Cloudflare Durable Object pinned with `locationHint: "wnam"` and streams the raw response body straight to the browser without calling `resp.json()` inside the Worker (avoiding the 10ms Worker CPU ceiling on large 4K Base64 payloads).
- **Client-side EXIF weld-back & iOS Photos timeline:** Source photos stay in local `IndexedDB` (rolling 20 rolls). Exported frames have original capture timestamp, timezone, lens metadata, and `Orientation = 1` welded back in the browser via `exifr` + `piexifjs`, then drop directly into the native iOS Photos timeline via `navigator.share({ files })`.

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
5. Deploy to your own Cloudflare account:
   ```bash
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put DARKROOM_PASSCODE
   npm run deploy
   ```

## License

MIT
