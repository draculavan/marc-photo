import exifr from "exifr";
import piexif from "piexifjs";
import type { AspectRatio } from "../../shared/contracts";

export interface ExifMetadata {
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  make?: string;
  model?: string;
  lensModel?: string;
  lensMake?: string;
  focalLength?: number;
  fNumber?: number;
  exposureTime?: number;
  iso?: number;
  orientation?: number;
  width?: number;
  height?: number;
  hasExif: boolean;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\0/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function toPositiveNumber(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    return value.length > 0 ? toPositiveNumber(value[0]) : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function toOrientation(value: unknown): number | undefined {
  const num = toPositiveNumber(value);
  if (num === undefined) return undefined;
  const int = Math.round(num);
  return int >= 1 && int <= 8 ? int : undefined;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatExifDateValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = cleanString(value);
    if (!cleaned) return undefined;
    const match = cleaned.match(
      /^(\d{4})[:-](\d{2})[:-](\d{2})[T ](\d{2}):(\d{2}):(\d{2})/
    );
    if (match) {
      return `${match[1]}:${match[2]}:${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
    }
    return cleaned;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    // Format local wall-clock components directly — never .toISOString() which shifts UTC
    const y = value.getFullYear();
    const m = pad2(value.getMonth() + 1);
    const d = pad2(value.getDate());
    const hh = pad2(value.getHours());
    const mm = pad2(value.getMinutes());
    const ss = pad2(value.getSeconds());
    return `${y}:${m}:${d} ${hh}:${mm}:${ss}`;
  }

  return undefined;
}

export async function readPhotoExif(file: Blob): Promise<ExifMetadata> {
  try {
    const raw = (await exifr.parse(file, {
      reviveValues: false,
      translateKeys: true,
      translateValues: false,
    })) as Record<string, unknown> | null | undefined;

    if (!raw || typeof raw !== "object") {
      return { hasExif: false };
    }

    const dateTimeOriginal = formatExifDateValue(
      raw.DateTimeOriginal ?? raw.DateTimeDigitized ?? raw.CreateDate
    );
    const offsetTimeOriginal = cleanString(
      raw.OffsetTimeOriginal ??
        raw["36881"] ??
        raw.OffsetTimeDigitized ??
        raw["36882"] ??
        raw.OffsetTime
    );
    const make = cleanString(raw.Make);
    const model = cleanString(raw.Model);
    const lensModel = cleanString(raw.LensModel ?? raw.Lens);
    const lensMake = cleanString(raw.LensMake);
    const focalLength = toPositiveNumber(raw.FocalLength);
    const fNumber = toPositiveNumber(raw.FNumber);
    const exposureTime = toPositiveNumber(raw.ExposureTime);
    const iso = toPositiveNumber(
      raw.ISOSpeedRatings ?? raw.ISO ?? raw.RecommendedExposureIndex
    );
    const orientation = toOrientation(raw.Orientation);
    const width = toPositiveNumber(
      raw.ExifImageWidth ?? raw.PixelXDimension ?? raw.ImageWidth
    );
    const height = toPositiveNumber(
      raw.ExifImageHeight ?? raw.PixelYDimension ?? raw.ImageHeight
    );

    const hasExif = Boolean(
      dateTimeOriginal ||
        offsetTimeOriginal ||
        make ||
        model ||
        lensModel ||
        lensMake ||
        focalLength !== undefined ||
        fNumber !== undefined ||
        exposureTime !== undefined ||
        iso !== undefined ||
        (orientation !== undefined && orientation !== 1)
    );

    return {
      dateTimeOriginal,
      offsetTimeOriginal,
      make,
      model,
      lensModel,
      lensMake,
      focalLength,
      fNumber,
      exposureTime,
      iso: iso !== undefined ? Math.round(iso) : undefined,
      orientation,
      width,
      height,
      hasExif,
    };
  } catch {
    return { hasExif: false };
  }
}

function dedupePair(prefix?: string, main?: string): string | undefined {
  if (prefix && main) {
    if (main.toLowerCase().startsWith(prefix.toLowerCase())) {
      return main;
    }
    return `${prefix} ${main}`;
  }
  return main || prefix || undefined;
}

function formatFocalLength(focalLength?: number): string | undefined {
  if (focalLength === undefined || !Number.isFinite(focalLength) || focalLength <= 0) {
    return undefined;
  }
  return Number.isInteger(focalLength)
    ? `${focalLength}mm`
    : `${Number(focalLength.toFixed(1))}mm`;
}

function formatFNumber(fNumber?: number): string | undefined {
  if (fNumber === undefined || !Number.isFinite(fNumber) || fNumber <= 0) {
    return undefined;
  }
  return Number.isInteger(fNumber)
    ? `f/${fNumber}`
    : `f/${Number(fNumber.toFixed(1))}`;
}

function formatExposureTime(exposureTime?: number): string | undefined {
  if (exposureTime === undefined || !Number.isFinite(exposureTime) || exposureTime <= 0) {
    return undefined;
  }
  if (exposureTime < 1) {
    const denom = Math.round(1 / exposureTime);
    if (denom > 1) {
      return `1/${denom}s`;
    }
  }
  return Number.isInteger(exposureTime)
    ? `${exposureTime}s`
    : `${Number(exposureTime.toFixed(2))}s`;
}

function formatDisplayDate(dateTimeOriginal?: string, offsetTimeOriginal?: string): string | undefined {
  if (!dateTimeOriginal) return undefined;
  const normalized = dateTimeOriginal.replace(
    /^(\d{4}):(\d{2}):(\d{2})/,
    "$1-$2-$3"
  );
  return offsetTimeOriginal ? `${normalized} ${offsetTimeOriginal}` : normalized;
}

export function formatExifBarLines(
  exif: ExifMetadata,
  aspectRatio: AspectRatio
): { primary: string; secondary: string } {
  if (!exif.hasExif) {
    const dims =
      exif.width && exif.height ? `${Math.round(exif.width)}×${Math.round(exif.height)}` : undefined;
    return {
      primary: "NO EXIF · DIGITAL",
      secondary: [dims, aspectRatio].filter(Boolean).join(" · "),
    };
  }

  const camera = dedupePair(exif.make, exif.model);
  const lens = dedupePair(exif.lensMake, exif.lensModel);
  const dateDisplay = formatDisplayDate(exif.dateTimeOriginal, exif.offsetTimeOriginal);

  const primaryParts = [camera, lens].filter((v): v is string => Boolean(v));
  const usedDateAsPrimary = primaryParts.length === 0 && Boolean(dateDisplay);
  const primary =
    primaryParts.length > 0
      ? primaryParts.join(" · ")
      : dateDisplay || "CAMERA METADATA";

  const secondaryParts = [
    formatFocalLength(exif.focalLength),
    formatFNumber(exif.fNumber),
    formatExposureTime(exif.exposureTime),
    exif.iso !== undefined ? `ISO ${exif.iso}` : undefined,
    usedDateAsPrimary ? undefined : dateDisplay,
    aspectRatio,
  ].filter((v): v is string => Boolean(v));

  return {
    primary,
    secondary: secondaryParts.join(" · "),
  };
}

const OFFSET_TIME_ORIGINAL_TAG = 36881;
const OFFSET_TIME_DIGITIZED_TAG = 36882;
const DEFAULT_MASTER_FILENAME = "marcphoto_master.jpg";

function sanitizeAscii(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ascii = value
    .replace(/\0/g, "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
  return ascii.length > 0 ? ascii : undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  const num = toPositiveNumber(value);
  if (num === undefined) return undefined;
  const rounded = Math.round(num);
  return rounded >= 1 ? rounded : undefined;
}

const EXIF_UINT16_MAX = 0xffff;
const EXIF_UINT32_MAX = 0xffff_ffff;

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function normalizeExifRational(rawNum: number, rawDen: number): [number, number] {
  let num = rawNum;
  let den = rawDen;

  if (num > EXIF_UINT32_MAX || den > EXIF_UINT32_MAX) {
    const factor = Math.max(num, den) / EXIF_UINT32_MAX;
    num = num / factor;
    den = den / factor;
  }

  let intNum = Math.min(EXIF_UINT32_MAX, Math.max(1, Math.round(num)));
  let intDen = Math.min(EXIF_UINT32_MAX, Math.max(1, Math.round(den)));

  const divisor = gcd(intNum, intDen);
  intNum = Math.min(EXIF_UINT32_MAX, Math.max(1, Math.round(intNum / divisor)));
  intDen = Math.min(EXIF_UINT32_MAX, Math.max(1, Math.round(intDen / divisor)));

  return [intNum, intDen];
}

function toExifRational(
  value: unknown,
  preferReciprocal = false
): [number, number] | undefined {
  const num = toPositiveNumber(value);
  if (num === undefined) return undefined;

  if (preferReciprocal && num < 1) {
    const recip = Math.round(1 / num);
    if (recip >= 2 && Math.abs(1 / recip - num) / num <= 0.005) {
      return normalizeExifRational(1, recip);
    }
    const scale = 1_000_000;
    const scaled = Math.max(1, Math.round(num * scale));
    return normalizeExifRational(scaled, scale);
  }

  const scale = num > 100_000 ? 1 : 10_000;
  const scaled = Math.max(1, Math.round(num * scale));
  return normalizeExifRational(scaled, scale);
}

export function registerPiexifExtensionTags(): void {
  if (!piexif.TAGS) {
    return;
  }
  if (!piexif.TAGS.Exif) {
    piexif.TAGS.Exif = {};
  }
  // piexifjs@1.0.6 omits OffsetTimeOriginal/Digitized and does not export piexif.TYPES
  piexif.TAGS.Exif[OFFSET_TIME_ORIGINAL_TAG] = {
    name: "OffsetTimeOriginal",
    type: "Ascii",
  };
  piexif.TAGS.Exif[OFFSET_TIME_DIGITIZED_TAG] = {
    name: "OffsetTimeDigitized",
    type: "Ascii",
  };
}

export function buildExifDict(
  exif: ExifMetadata,
  pixelWidth?: number,
  pixelHeight?: number
): piexif.ExifDict {
  registerPiexifExtensionTags();

  const zeroth: { [key: number]: string | number | [number, number] } = {
    [piexif.ImageIFD.Orientation]: 1,
    [piexif.ImageIFD.Software]: "Marc Photo",
  };

  const make = sanitizeAscii(exif.make);
  if (make) {
    zeroth[piexif.ImageIFD.Make] = make;
  }

  const model = sanitizeAscii(exif.model);
  if (model) {
    zeroth[piexif.ImageIFD.Model] = model;
  }

  const wallClockDate = sanitizeAscii(formatExifDateValue(exif.dateTimeOriginal));
  if (wallClockDate) {
    zeroth[piexif.ImageIFD.DateTime] = wallClockDate;
  }

  const exifIfd: { [key: number]: string | number | [number, number] } = {};

  if (wallClockDate) {
    exifIfd[piexif.ExifIFD.DateTimeOriginal] = wallClockDate;
    exifIfd[piexif.ExifIFD.DateTimeDigitized] = wallClockDate;
  }

  const offsetTime = sanitizeAscii(exif.offsetTimeOriginal);
  if (offsetTime) {
    exifIfd[OFFSET_TIME_ORIGINAL_TAG] = offsetTime;
    exifIfd[OFFSET_TIME_DIGITIZED_TAG] = offsetTime;
  }

  const lensMake = sanitizeAscii(exif.lensMake);
  if (lensMake) {
    exifIfd[piexif.ExifIFD.LensMake] = lensMake;
  }

  const lensModel = sanitizeAscii(exif.lensModel);
  if (lensModel) {
    exifIfd[piexif.ExifIFD.LensModel] = lensModel;
  }

  const focalLength = toExifRational(exif.focalLength, false);
  if (focalLength) {
    exifIfd[piexif.ExifIFD.FocalLength] = focalLength;
  }

  const fNumber = toExifRational(exif.fNumber, false);
  if (fNumber) {
    exifIfd[piexif.ExifIFD.FNumber] = fNumber;
  }

  const exposureTime = toExifRational(exif.exposureTime, true);
  if (exposureTime) {
    exifIfd[piexif.ExifIFD.ExposureTime] = exposureTime;
  }

  const iso = toPositiveInt(exif.iso);
  if (iso !== undefined) {
    exifIfd[piexif.ExifIFD.ISOSpeedRatings] = Math.min(EXIF_UINT16_MAX, iso);
  }

  const xDim = toPositiveInt(pixelWidth ?? exif.width);
  if (xDim !== undefined) {
    exifIfd[piexif.ExifIFD.PixelXDimension] = Math.min(EXIF_UINT32_MAX, xDim);
  }

  const yDim = toPositiveInt(pixelHeight ?? exif.height);
  if (yDim !== undefined) {
    exifIfd[piexif.ExifIFD.PixelYDimension] = Math.min(EXIF_UINT32_MAX, yDim);
  }

  return {
    "0th": zeroth,
    Exif: exifIfd,
    GPS: {},
    "1st": {},
    thumbnail: null as unknown as string,
  };
}

interface DecodedExportImage {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void;
  cleanup: () => void;
}

async function decodeMasterBlob(blob: Blob): Promise<DecodedExportImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob, {
        imageOrientation: "from-image",
      });
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          width: bitmap.width,
          height: bitmap.height,
          draw: (ctx, width, height) => {
            ctx.drawImage(bitmap, 0, 0, width, height);
          },
          cleanup: () => {
            try {
              bitmap.close();
            } catch {
              // ignore already-closed bitmap
            }
          },
        };
      }
      bitmap.close();
    } catch {
      // Fallback to native <img> element decoding
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码成片以写入 EXIF"));
      el.src = url;
    });

    if (typeof img.decode === "function") {
      try {
        await img.decode();
      } catch {
        // onload already succeeded
      }
    }

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) {
      throw new Error("成片尺寸无效，无法导出");
    }

    return {
      width,
      height,
      draw: (ctx, targetWidth, targetHeight) => {
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
      },
      cleanup: () => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore revoke error
        }
      },
    };
  } catch (err) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore revoke error
    }
    throw err;
  }
}

async function dataUrlToUint8Array(dataUrl: string): Promise<Uint8Array<ArrayBuffer>> {
  const fromBase64 = (
    Uint8Array as unknown as {
      fromBase64?: (b64: string) => Uint8Array<ArrayBuffer>;
    }
  ).fromBase64;
  if (typeof fromBase64 === "function") {
    const commaIdx = dataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    return fromBase64(base64);
  }
  if (typeof fetch === "function") {
    try {
      const resp = await fetch(dataUrl);
      if (resp.ok) {
        const buf = await resp.arrayBuffer();
        return new Uint8Array(buf);
      }
    } catch {
      // Fallback below if restricted data URL fetch
    }
  }
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const binary = atob(base64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export async function exportMasterWithExif(
  masterBlob: Blob,
  exif: ExifMetadata = { hasExif: false },
  filename?: string
): Promise<File> {
  const safeFilename =
    filename && filename.trim().length > 0
      ? filename.trim()
      : DEFAULT_MASTER_FILENAME;

  const decoded = await decodeMasterBlob(masterBlob);
  const canvas = document.createElement("canvas");
  canvas.width = decoded.width;
  canvas.height = decoded.height;

  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("无法创建 2D 导出画布");
    }

    decoded.draw(ctx, decoded.width, decoded.height);
    const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.95);
    const exifDict = buildExifDict(exif, decoded.width, decoded.height);
    const exifBytes = piexif.dump(exifDict);
    const weldedDataUrl = piexif.insert(exifBytes, jpegDataUrl);
    const jpegBytes = await dataUrlToUint8Array(weldedDataUrl);

    return new File([jpegBytes], safeFilename, {
      type: "image/jpeg",
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    decoded.cleanup();
  }
}
