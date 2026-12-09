import type { ApiErrorResponse } from "../shared/contracts.ts";

export const PASSCODE_HEADER = "X-Darkroom-Passcode";

const textEncoder = new TextEncoder();

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return new Uint8Array(digest);
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256Bytes(value);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function passcodeHash(passcode: string): Promise<string> {
  return sha256Hex(passcode);
}

/**
 * Constant-time SHA-256 verification across all 32 digest bytes.
 * Rejects empty/missing passcodes unconditionally.
 */
export async function verifyPasscodeConstantTime(
  providedPasscode: string | null | undefined,
  expectedPasscode: string | null | undefined,
): Promise<boolean> {
  if (!providedPasscode || !expectedPasscode) {
    return false;
  }
  if (providedPasscode.length === 0 || expectedPasscode.length === 0) {
    return false;
  }

  const [providedDigest, expectedDigest] = await Promise.all([
    sha256Bytes(providedPasscode),
    sha256Bytes(expectedPasscode),
  ]);

  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= providedDigest[i] ^ expectedDigest[i];
  }
  return diff === 0;
}

export function unauthorizedResponse(): Response {
  const body: ApiErrorResponse = { ok: false, error: "UNAUTHORIZED" };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function requireDarkroomAuth(
  request: Request,
  env: { DARKROOM_PASSCODE?: string },
): Promise<Response | null> {
  const provided = request.headers.get(PASSCODE_HEADER);
  const ok = await verifyPasscodeConstantTime(provided, env.DARKROOM_PASSCODE);
  return ok ? null : unauthorizedResponse();
}
