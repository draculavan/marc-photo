export async function acquireWakeLock(): Promise<WakeLockSentinel | null> {
  try {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      return null;
    }
    const wakeLockApi = navigator.wakeLock;
    if (!wakeLockApi || typeof wakeLockApi.request !== "function") {
      return null;
    }
    return await wakeLockApi.request("screen");
  } catch {
    return null;
  }
}

export async function releaseWakeLock(sentinel: WakeLockSentinel | null): Promise<void> {
  if (!sentinel) return;
  try {
    if (!sentinel.released) {
      await sentinel.release();
    }
  } catch {
    // Ignore already-released or unsupported wake lock errors
  }
}

export async function downloadBlobFallback(blob: Blob, filename: string): Promise<void> {
  if (typeof document === "undefined") return;

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";

  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    window.setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore cleanup failure
      }
    }, 1000);
  }
}

export type ExportMethod = "share" | "download" | "cancelled";

function isDesktopShareFallback(): boolean {
  if (typeof navigator === "undefined") {
    return true;
  }

  const ua = navigator.userAgent || "";
  const isTouchMac =
    navigator.platform === "MacIntel" &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1;
  if (isTouchMac) {
    return false;
  }

  if (
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(
      ua
    )
  ) {
    return false;
  }

  if (/Windows|Macintosh|Mac OS X|Linux|CrOS/i.test(ua)) {
    return true;
  }

  return false;
}

function canAttemptFileShare(jpegFile: File): boolean {
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
    return false;
  }
  if (isDesktopShareFallback()) {
    return false;
  }
  if (typeof navigator.canShare === "function") {
    try {
      return navigator.canShare({ files: [jpegFile] });
    } catch {
      return false;
    }
  }
  return true;
}

export async function shareOrDownloadMaster(
  jpegFile: File
): Promise<ExportMethod> {
  if (canAttemptFileShare(jpegFile)) {
    try {
      // Strictly omit title, text, and url so iOS Photos Share Sheet offers "Save Image"
      await navigator.share({ files: [jpegFile] });
      return "share";
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "AbortError"
      ) {
        return "cancelled";
      }
      // Fall back to direct file download on NotAllowedError / TypeError / unsupported environments
    }
  }

  await downloadBlobFallback(
    jpegFile,
    jpegFile.name || "marcphoto_master.jpg"
  );
  return "download";
}
