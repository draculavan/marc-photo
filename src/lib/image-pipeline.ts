import type { AspectRatio } from "../../shared/contracts";
import { matchClosestAspectRatio } from "./aspect";
import { readPhotoExif, type ExifMetadata } from "./exif";

const MAX_WORKING_EDGE = 2048;
const MAX_PROOF_EDGE = 1024;
const MAX_PREVIEW_EDGE = 640;
const WORKING_MAX_BYTES = 1_200_000;
const PROOF_MAX_BYTES = 220_000;
const WORKING_QUALITIES = [0.88, 0.82, 0.76, 0.70, 0.64];
const PROOF_QUALITIES = [0.80, 0.72, 0.65, 0.58];
const PREVIEW_QUALITY = 0.82;

export interface PreparedMasterImage {
  workingBlob: Blob;
  workingBase64: string;
  workingObjectUrl: string;
  proofBase64: string;
  previewBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  aspectRatio: AspectRatio;
  exif: ExifMetadata;
}

export interface PreparedReferenceImage {
  workingBlob: Blob;
  workingBase64: string;
  workingObjectUrl: string;
  proofBase64: string;
  previewBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
}

interface DecodedUprightSource {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, targetWidth: number, targetHeight: number) => void;
  cleanup: () => void;
}

async function decodeViaHtmlImage(file: Blob): Promise<DecodedUprightSource> {
  const tempUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码所选图片，请确认文件未损坏"));
      el.src = tempUrl;
    });

    if (typeof img.decode === "function") {
      try {
        await img.decode();
      } catch {
        // onload already succeeded; proceed with loaded bitmap
      }
    }

    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) {
      throw new Error("图片尺寸无效");
    }

    return {
      width,
      height,
      draw: (ctx, targetWidth, targetHeight) => {
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
      },
      cleanup: () => {
        revokeObjectUrlSafe(tempUrl);
      },
    };
  } catch (err) {
    revokeObjectUrlSafe(tempUrl);
    throw err;
  }
}

async function decodeUprightImage(file: Blob): Promise<DecodedUprightSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      });
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          width: bitmap.width,
          height: bitmap.height,
          draw: (ctx, targetWidth, targetHeight) => {
            ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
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
      // Fallback to native <img> decoding (e.g. WebKit edge cases)
    }
  }

  return decodeViaHtmlImage(file);
}

function fitWithinEdge(
  srcWidth: number,
  srcHeight: number,
  maxEdge: number
): { width: number; height: number } {
  const longEdge = Math.max(srcWidth, srcHeight);
  if (longEdge <= maxEdge) {
    return {
      width: Math.max(1, Math.round(srcWidth)),
      height: Math.max(1, Math.round(srcHeight)),
    };
  }
  const scale = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(srcWidth * scale)),
    height: Math.max(1, Math.round(srcHeight * scale)),
  };
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("画布导出 JPEG 失败"));
          return;
        }
        resolve(blob);
      },
      "image/jpeg",
      quality
    );
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("图片 Base64 编码失败"));
        return;
      }
      const commaIdx = reader.result.indexOf(",");
      resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error("读取图片编码失败"));
    reader.readAsDataURL(blob);
  });
}

async function encodeScaledJpeg(
  source: DecodedUprightSource,
  maxEdge: number,
  qualities: readonly number[],
  maxBytes?: number
): Promise<{ blob: Blob; width: number; height: number }> {
  const { width, height } = fitWithinEdge(source.width, source.height, maxEdge);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error("无法创建 2D 图像处理上下文");
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  source.draw(ctx, width, height);

  try {
    let chosenBlob = await canvasToJpegBlob(canvas, qualities[0]);
    if (maxBytes !== undefined && chosenBlob.size > maxBytes) {
      for (let i = 1; i < qualities.length; i++) {
        chosenBlob = await canvasToJpegBlob(canvas, qualities[i]);
        if (chosenBlob.size <= maxBytes) {
          break;
        }
      }
    }
    return { blob: chosenBlob, width, height };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function prepareWorkingMaster(file: File): Promise<PreparedMasterImage> {
  const [exif, source] = await Promise.all([
    readPhotoExif(file),
    decodeUprightImage(file),
  ]);

  try {
    const working = await encodeScaledJpeg(
      source,
      MAX_WORKING_EDGE,
      WORKING_QUALITIES,
      WORKING_MAX_BYTES
    );
    const proof = await encodeScaledJpeg(
      source,
      MAX_PROOF_EDGE,
      PROOF_QUALITIES,
      PROOF_MAX_BYTES
    );
    const preview = await encodeScaledJpeg(source, MAX_PREVIEW_EDGE, [PREVIEW_QUALITY]);

    const [workingBase64, proofBase64, previewBase64] = await Promise.all([
      blobToBase64(working.blob),
      blobToBase64(proof.blob),
      blobToBase64(preview.blob),
    ]);

    const workingObjectUrl = URL.createObjectURL(working.blob);
    const aspectRatio = matchClosestAspectRatio(working.width, working.height);

    const enrichedExif: ExifMetadata = {
      ...exif,
      width: exif.width ?? source.width,
      height: exif.height ?? source.height,
    };

    return {
      workingBlob: working.blob,
      workingBase64,
      workingObjectUrl,
      proofBase64,
      previewBase64,
      mimeType: "image/jpeg",
      width: working.width,
      height: working.height,
      aspectRatio,
      exif: enrichedExif,
    };
  } finally {
    source.cleanup();
  }
}

export async function prepareReferenceImage(file: File): Promise<PreparedReferenceImage> {
  const source = await decodeUprightImage(file);

  try {
    const working = await encodeScaledJpeg(
      source,
      MAX_WORKING_EDGE,
      WORKING_QUALITIES,
      WORKING_MAX_BYTES
    );
    const proof = await encodeScaledJpeg(
      source,
      MAX_PROOF_EDGE,
      PROOF_QUALITIES,
      PROOF_MAX_BYTES
    );
    const preview = await encodeScaledJpeg(source, MAX_PREVIEW_EDGE, [PREVIEW_QUALITY]);

    const [workingBase64, proofBase64, previewBase64] = await Promise.all([
      blobToBase64(working.blob),
      blobToBase64(proof.blob),
      blobToBase64(preview.blob),
    ]);

    const workingObjectUrl = URL.createObjectURL(working.blob);

    return {
      workingBlob: working.blob,
      workingBase64,
      workingObjectUrl,
      proofBase64,
      previewBase64,
      mimeType: "image/jpeg",
      width: working.width,
      height: working.height,
    };
  } finally {
    source.cleanup();
  }
}

export async function restoreMasterFromBlob(
  image1Blob: Blob,
  exif: ExifMetadata,
  aspectRatio: AspectRatio
): Promise<PreparedMasterImage> {
  const source = await decodeViaHtmlImage(image1Blob);
  try {
    const proof = await encodeScaledJpeg(
      source,
      MAX_PROOF_EDGE,
      PROOF_QUALITIES,
      PROOF_MAX_BYTES
    );
    const preview = await encodeScaledJpeg(source, MAX_PREVIEW_EDGE, [PREVIEW_QUALITY]);

    const [workingBase64, proofBase64, previewBase64] = await Promise.all([
      blobToBase64(image1Blob),
      blobToBase64(proof.blob),
      blobToBase64(preview.blob),
    ]);

    const workingObjectUrl = URL.createObjectURL(image1Blob);

    return {
      workingBlob: image1Blob,
      workingBase64,
      workingObjectUrl,
      proofBase64,
      previewBase64,
      mimeType: "image/jpeg",
      width: source.width,
      height: source.height,
      aspectRatio,
      exif,
    };
  } finally {
    source.cleanup();
  }
}

export function revokeObjectUrlSafe(url?: string | null): void {
  if (typeof url !== "string" || !url.startsWith("blob:")) {
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors on already-released URLs
  }
}
