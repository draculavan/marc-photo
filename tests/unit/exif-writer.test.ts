import { describe, expect, it } from "vitest";
import piexif from "piexifjs";
import {
  buildExifDict,
  readPhotoExif,
  registerPiexifExtensionTags,
  type ExifMetadata,
} from "../../src/lib/exif.ts";

// Valid 1x1 black JPEG encoded as base64 data URL (no DOM <canvas> required)
const MINIMAL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==";
const MINIMAL_JPEG_DATA_URL = `data:image/jpeg;base64,${MINIMAL_JPEG_BASE64}`;

function dataUrlToBlob(dataUrl: string): Blob {
  const base64 = dataUrl.split(",")[1] ?? "";
  const bytes = Uint8Array.from(Buffer.from(base64, "base64"));
  return new Blob([bytes], { type: "image/jpeg" });
}

describe("exif.ts — piexifjs EXIF weld-back writer", () => {
  it("registerPiexifExtensionTags registers OffsetTimeOriginal (36881) and OffsetTimeDigitized (36882)", () => {
    registerPiexifExtensionTags();

    expect(piexif.TAGS.Exif[36881]).toEqual({
      name: "OffsetTimeOriginal",
      type: "Ascii",
    });
    expect(piexif.TAGS.Exif[36882]).toEqual({
      name: "OffsetTimeDigitized",
      type: "Ascii",
    });
  });

  it("welds full camera EXIF into JPEG data URL with Orientation=1 forced and reloads accurately via piexif.load", async () => {
    registerPiexifExtensionTags();

    const sourceExif: ExifMetadata = {
      hasExif: true,
      orientation: 6, // Must be normalized to 1 on export
      make: "Canon",
      model: "Canon EOS R5",
      lensMake: "Canon",
      lensModel: "RF50mm F1.2 L USM",
      dateTimeOriginal: "2026:12:05 21:34:18",
      offsetTimeOriginal: "+08:00",
      focalLength: 50,
      fNumber: 1.4,
      exposureTime: 1 / 250,
      iso: 800,
      width: 848,
      height: 1264,
    };

    const exifDict = buildExifDict(sourceExif, 1696, 2528);
    const exifBytes = piexif.dump(exifDict);
    const weldedDataUrl = piexif.insert(exifBytes, MINIMAL_JPEG_DATA_URL);
    expect(weldedDataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);

    const reloaded = piexif.load(weldedDataUrl);
    const zeroth = reloaded["0th"] ?? {};
    const exifIfd = reloaded.Exif ?? {};

    // Forced upright orientation & software signature
    expect(zeroth[piexif.ImageIFD.Orientation]).toBe(1);
    expect(zeroth[piexif.ImageIFD.Software]).toBe("Marc Photo");
    expect(zeroth[piexif.ImageIFD.Make]).toBe("Canon");
    expect(zeroth[piexif.ImageIFD.Model]).toBe("Canon EOS R5");
    expect(zeroth[piexif.ImageIFD.DateTime]).toBe("2026:12:05 21:34:18");

    // Date, timezone offset, lens, ISO, dimensions
    expect(exifIfd[piexif.ExifIFD.DateTimeOriginal]).toBe("2026:12:05 21:34:18");
    expect(exifIfd[piexif.ExifIFD.DateTimeDigitized]).toBe("2026:12:05 21:34:18");
    expect(exifIfd[36881]).toBe("+08:00");
    expect(exifIfd[36882]).toBe("+08:00");
    expect(exifIfd[piexif.ExifIFD.LensMake]).toBe("Canon");
    expect(exifIfd[piexif.ExifIFD.LensModel]).toBe("RF50mm F1.2 L USM");
    expect(exifIfd[piexif.ExifIFD.ISOSpeedRatings]).toBe(800);
    expect(exifIfd[piexif.ExifIFD.PixelXDimension]).toBe(1696);
    expect(exifIfd[piexif.ExifIFD.PixelYDimension]).toBe(2528);

    // Rational [num, den] integer tuples
    const focalTuple = exifIfd[piexif.ExifIFD.FocalLength] as [number, number];
    expect(Array.isArray(focalTuple)).toBe(true);
    expect(Number.isInteger(focalTuple[0])).toBe(true);
    expect(Number.isInteger(focalTuple[1])).toBe(true);
    expect(focalTuple[0] / focalTuple[1]).toBeCloseTo(50, 4);

    const fNumberTuple = exifIfd[piexif.ExifIFD.FNumber] as [number, number];
    expect(Array.isArray(fNumberTuple)).toBe(true);
    expect(Number.isInteger(fNumberTuple[0])).toBe(true);
    expect(Number.isInteger(fNumberTuple[1])).toBe(true);
    expect(fNumberTuple[0] / fNumberTuple[1]).toBeCloseTo(1.4, 4);

    const exposureTuple = exifIfd[piexif.ExifIFD.ExposureTime] as [number, number];
    expect(Array.isArray(exposureTuple)).toBe(true);
    expect(Number.isInteger(exposureTuple[0])).toBe(true);
    expect(Number.isInteger(exposureTuple[1])).toBe(true);
    expect(exposureTuple[0] / exposureTuple[1]).toBeCloseTo(1 / 250, 6);

    // Round-trip through exifr reader as well (shim FileReader for Node Blob support)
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
      const parsedBack = await readPhotoExif(dataUrlToBlob(weldedDataUrl));
      expect(parsedBack.hasExif).toBe(true);
      expect(parsedBack.orientation).toBe(1);
      expect(parsedBack.make).toBe("Canon");
      expect(parsedBack.model).toBe("Canon EOS R5");
      expect(parsedBack.lensModel).toBe("RF50mm F1.2 L USM");
      expect(parsedBack.dateTimeOriginal).toBe("2026:12:05 21:34:18");
      expect(parsedBack.offsetTimeOriginal).toBe("+08:00");
      expect(parsedBack.focalLength).toBeCloseTo(50, 2);
      expect(parsedBack.fNumber).toBeCloseTo(1.4, 2);
      expect(parsedBack.exposureTime).toBeCloseTo(1 / 250, 5);
      expect(parsedBack.iso).toBe(800);
    } finally {
      if (typeof prevFileReader === "undefined") {
        delete (globalThis as unknown as { FileReader?: unknown }).FileReader;
      }
    }
  });

  it("supports clean EXIF-less fallback without throwing", () => {
    registerPiexifExtensionTags();

    const exifless: ExifMetadata = {
      hasExif: false,
    };

    const exifDict = buildExifDict(exifless, 1024, 1536);
    const exifBytes = piexif.dump(exifDict);
    const weldedDataUrl = piexif.insert(exifBytes, MINIMAL_JPEG_DATA_URL);
    const reloaded = piexif.load(weldedDataUrl);

    const zeroth = reloaded["0th"] ?? {};
    const exifIfd = reloaded.Exif ?? {};

    expect(zeroth[piexif.ImageIFD.Orientation]).toBe(1);
    expect(zeroth[piexif.ImageIFD.Software]).toBe("Marc Photo");
    expect(zeroth[piexif.ImageIFD.Make]).toBeUndefined();
    expect(zeroth[piexif.ImageIFD.Model]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.DateTimeOriginal]).toBeUndefined();
    expect(exifIfd[36881]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.LensModel]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.PixelXDimension]).toBe(1024);
    expect(exifIfd[piexif.ExifIFD.PixelYDimension]).toBe(1536);
  });

  it("sanitizes non-ASCII strings and omits invalid/non-positive numeric tags", () => {
    registerPiexifExtensionTags();

    const dirtyExif: ExifMetadata = {
      hasExif: true,
      orientation: 8,
      make: "Leica\0 徕卡",
      model: "M11\u0000",
      lensModel: "Summilux-M 50mm f/1.4™",
      dateTimeOriginal: "2026:12:08 19:00:00",
      offsetTimeOriginal: "+08:00",
      focalLength: 0,
      fNumber: -2.8,
      exposureTime: Number.NaN,
      iso: 0,
    };

    const exifDict = buildExifDict(dirtyExif);
    const weldedDataUrl = piexif.insert(piexif.dump(exifDict), MINIMAL_JPEG_DATA_URL);
    const reloaded = piexif.load(weldedDataUrl);

    const zeroth = reloaded["0th"] ?? {};
    const exifIfd = reloaded.Exif ?? {};

    expect(zeroth[piexif.ImageIFD.Orientation]).toBe(1);
    expect(zeroth[piexif.ImageIFD.Software]).toBe("Marc Photo");
    expect(zeroth[piexif.ImageIFD.Make]).toBe("Leica");
    expect(zeroth[piexif.ImageIFD.Model]).toBe("M11");
    expect(exifIfd[piexif.ExifIFD.LensModel]).toBe("Summilux-M 50mm f/1.4");
    expect(exifIfd[piexif.ExifIFD.FocalLength]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.FNumber]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.ExposureTime]).toBeUndefined();
    expect(exifIfd[piexif.ExifIFD.ISOSpeedRatings]).toBeUndefined();
  });
});
