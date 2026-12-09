import type { AspectRatio } from "../../shared/contracts";

export const GEMINI_ASPECT_RATIOS: ReadonlyArray<{ label: AspectRatio; value: number }> = [
  { label: "1:1", value: 1 },
  { label: "2:3", value: 2 / 3 },
  { label: "3:2", value: 3 / 2 },
  { label: "3:4", value: 3 / 4 },
  { label: "4:3", value: 4 / 3 },
  { label: "9:16", value: 9 / 16 },
  { label: "16:9", value: 16 / 9 },
];

export function matchClosestAspectRatio(width: number, height: number): AspectRatio {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "1:1";
  }

  const target = width / height;
  let best = GEMINI_ASPECT_RATIOS[0];
  let minDiff = Math.abs(target - best.value);

  for (let i = 1; i < GEMINI_ASPECT_RATIOS.length; i++) {
    const candidate = GEMINI_ASPECT_RATIOS[i];
    const diff = Math.abs(target - candidate.value);
    if (diff < minDiff) {
      minDiff = diff;
      best = candidate;
    }
  }

  return best.label;
}

export function aspectRatioToCss(aspect: AspectRatio): string {
  return aspect.replace(":", " / ");
}
