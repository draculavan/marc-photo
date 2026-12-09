import { describe, expect, it } from "vitest";
import piexif from "piexifjs";
import type { AspectRatio } from "../../shared/contracts.ts";
import {
  GEMINI_ASPECT_RATIOS,
  aspectRatioToCss,
  matchClosestAspectRatio,
} from "../../src/lib/aspect.ts";
import {
  type ExifMetadata,
  formatExifBarLines,
  readPhotoExif,
} from "../../src/lib/exif.ts";

// Minimal 1x1 JPEG (base64) for self-contained exifr parsing tests
const MINIMAL_1X1_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

function makeExifJpegBlob(orientation: number): Blob {
  const piexifAny = piexif as unknown as {
    TAGS: { Exif: Record<number, { name: string; type: string }> };
    ImageIFD: Record<string, number>;
    ExifIFD: Record<string, number>;
    dump: (obj: Record<string, unknown>) => string;
    insert: (exifBytes: string, dataUrl: string) => string;
  };

  piexifAny.TAGS.Exif[36881] = {
    name: "OffsetTimeOriginal",
    type: "Ascii",
  };

  const exifObj = {
    "0th": {
      [piexifAny.ImageIFD.Make]: "Canon",
      [piexifAny.ImageIFD.Model]: "Canon EOS R5",
      [piexifAny.ImageIFD.Orientation]: orientation,
    },
    Exif: {
      [piexifAny.ExifIFD.DateTimeOriginal]: "2026:12:05 21:34:18",
      [36881]: "+08:00",
      [piexifAny.ExifIFD.LensModel]: "RF50mm F1.2 L USM",
      [piexifAny.ExifIFD.FNumber]: [14, 10],
      [piexifAny.ExifIFD.ExposureTime]: [1, 250],
      [piexifAny.ExifIFD.ISOSpeedRatings]: 800,
      [piexifAny.ExifIFD.FocalLength]: [50, 1],
    },
    GPS: {},
    "1st": {},
    thumbnail: null,
  };

  const dataUrl = `data:image/jpeg;base64,${MINIMAL_1X1_JPEG_BASE64}`;
  const withExifDataUrl = piexifAny.insert(piexifAny.dump(exifObj), dataUrl);
  const b64 = withExifDataUrl.split(",")[1];
  const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
  return new Blob([bytes], { type: "image/jpeg" });
}

describe("aspect.ts — matchClosestAspectRatio & aspectRatioToCss", () => {
  it("supports all 7 Gemini native aspect ratios", () => {
    expect(GEMINI_ASPECT_RATIOS.map((r) => r.label)).toEqual([
      "1:1",
      "2:3",
      "3:2",
      "3:4",
      "4:3",
      "9:16",
      "16:9",
    ]);
  });

  it("matches exact and real-world dimensions to the closest native aspect ratio", () => {
    const cases: Array<{ w: number; h: number; expected: AspectRatio }> = [
      { w: 2048, h: 2048, expected: "1:1" },
      { w: 848, h: 1264, expected: "2:3" }, // real portrait sample
      { w: 1264, h: 848, expected: "3:2" }, // real landscape sample
      { w: 3024, h: 4032, expected: "3:4" },
      { w: 4032, h: 3024, expected: "4:3" },
      { w: 1080, h: 1920, expected: "9:16" },
      { w: 1920, h: 1080, expected: "16:9" },
      // Near-matches
      { w: 1024, h: 1000, expected: "1:1" },
      { w: 1000, h: 1490, expected: "2:3" },
      { w: 1490, h: 1000, expected: "3:2" },
      { w: 1000, h: 1320, expected: "3:4" },
      { w: 1320, h: 1000, expected: "4:3" },
      { w: 920, h: 1600, expected: "9:16" },
      { w: 1600, h: 920, expected: "16:9" },
    ];

    for (const { w, h, expected } of cases) {
      expect(matchClosestAspectRatio(w, h)).toBe(expected);
    }
  });

  it("falls back safely to 1:1 on invalid or non-positive dimensions", () => {
    expect(matchClosestAspectRatio(0, 100)).toBe("1:1");
    expect(matchClosestAspectRatio(100, 0)).toBe("1:1");
    expect(matchClosestAspectRatio(-848, 1264)).toBe("1:1");
    expect(matchClosestAspectRatio(Number.NaN, 1000)).toBe("1:1");
    expect(matchClosestAspectRatio(1000, Number.POSITIVE_INFINITY)).toBe("1:1");
  });

  it("formats every AspectRatio as valid CSS aspect-ratio syntax", () => {
    const expectedCss: Record<AspectRatio, string> = {
      "1:1": "1 / 1",
      "2:3": "2 / 3",
      "3:2": "3 / 2",
      "3:4": "3 / 4",
      "4:3": "4 / 3",
      "9:16": "9 / 16",
      "16:9": "16 / 9",
    };

    for (const [ratio, css] of Object.entries(expectedCss) as Array<[AspectRatio, string]>) {
      expect(aspectRatioToCss(ratio)).toBe(css);
    }
  });
});

describe("exif.ts — formatExifBarLines & readPhotoExif", () => {
  it("formats full Canon EXIF cleanly without duplicating Make in Model", () => {
    const exif: ExifMetadata = {
      hasExif: true,
      make: "Canon",
      model: "Canon EOS R5",
      lensModel: "RF50mm F1.2 L USM",
      dateTimeOriginal: "2026:12:05 21:34:18",
      offsetTimeOriginal: "+08:00",
      focalLength: 50,
      fNumber: 1.4,
      exposureTime: 1 / 250,
      iso: 800,
      orientation: 1,
    };

    const lines = formatExifBarLines(exif, "2:3");
    expect(lines.primary).toBe("Canon EOS R5 · RF50mm F1.2 L USM");
    expect(lines.secondary).toBe(
      "50mm · f/1.4 · 1/250s · ISO 800 · 2026-12-05 21:34:18 +08:00 · 2:3"
    );
  });

  it("joins Make and Model when Model does not start with Make and handles long exposures", () => {
    const exif: ExifMetadata = {
      hasExif: true,
      make: "Apple",
      model: "iPhone 16 Pro",
      lensMake: "Apple",
      lensModel: "iPhone 16 Pro back camera 6.765mm f/1.78",
      dateTimeOriginal: "2026:12:08 19:05:00",
      offsetTimeOriginal: "+08:00",
      focalLength: 24,
      fNumber: 1.78,
      exposureTime: 2,
      iso: 400,
    };

    const lines = formatExifBarLines(exif, "3:4");
    expect(lines.primary).toBe(
      "Apple iPhone 16 Pro · Apple iPhone 16 Pro back camera 6.765mm f/1.78"
    );
    expect(lines.secondary).toBe(
      "24mm · f/1.8 · 2s · ISO 400 · 2026-12-08 19:05:00 +08:00 · 3:4"
    );
  });

  it("handles partial EXIF (date only or orientation only) cleanly without empty separators", () => {
    const dateOnly: ExifMetadata = {
      hasExif: true,
      dateTimeOriginal: "2026:12:05 21:34:18",
      offsetTimeOriginal: "+08:00",
    };
    const dateLines = formatExifBarLines(dateOnly, "3:2");
    expect(dateLines.primary).toBe("2026-12-05 21:34:18 +08:00");
    expect(dateLines.secondary).toBe("3:2");

    const metaOnly: ExifMetadata = {
      hasExif: true,
      orientation: 6,
    };
    const metaLines = formatExifBarLines(metaOnly, "2:3");
    expect(metaLines.primary).toBe("CAMERA METADATA");
    expect(metaLines.secondary).toBe("2:3");
  });

  it("formats missing EXIF gracefully with NO EXIF · DIGITAL", () => {
    const noExifWithDims: ExifMetadata = {
      hasExif: false,
      width: 848,
      height: 1264,
    };
    expect(formatExifBarLines(noExifWithDims, "2:3")).toEqual({
      primary: "NO EXIF · DIGITAL",
      secondary: "848×1264 · 2:3",
    });

    const noExifBare: ExifMetadata = { hasExif: false };
    expect(formatExifBarLines(noExifBare, "1:1")).toEqual({
      primary: "NO EXIF · DIGITAL",
      secondary: "1:1",
    });
  });

  it("reads EXIF tags and numeric Orientation via readPhotoExif and handles EXIF-less blobs", async () => {
    const prevFileReader = (globalThis as unknown as { FileReader?: unknown }).FileReader;
    class NodeBlobFileReader {
      result: ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onloadend: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      readAsArrayBuffer(blob: Blob) {
        blob
          .arrayBuffer()
          .then((buf) => {
            this.result = buf;
            this.onload?.();
            this.onloadend?.();
          })
          .catch((err) => {
            this.onerror?.(err);
            this.onloadend?.();
          });
      }
    }
    if (typeof prevFileReader === "undefined") {
      (globalThis as unknown as { FileReader: unknown }).FileReader = NodeBlobFileReader;
    }

    try {
      const exifBlob = makeExifJpegBlob(6);
      const parsed = await readPhotoExif(exifBlob);

      expect(parsed.hasExif).toBe(true);
      expect(parsed.make).toBe("Canon");
      expect(parsed.model).toBe("Canon EOS R5");
      expect(parsed.lensModel).toBe("RF50mm F1.2 L USM");
      expect(parsed.dateTimeOriginal).toBe("2026:12:05 21:34:18");
      expect(parsed.offsetTimeOriginal).toBe("+08:00");
      expect(parsed.fNumber).toBeCloseTo(1.4, 2);
      expect(parsed.exposureTime).toBeCloseTo(1 / 250, 5);
      expect(parsed.iso).toBe(800);
      expect(parsed.focalLength).toBe(50);
      expect(parsed.orientation).toBe(6);

      const emptyParsed = await readPhotoExif(new Blob([new Uint8Array([1, 2, 3, 4])]));
      expect(emptyParsed).toEqual({ hasExif: false });
    } finally {
      if (typeof prevFileReader === "undefined") {
        delete (globalThis as unknown as { FileReader?: unknown }).FileReader;
      }
    }
  });
});
