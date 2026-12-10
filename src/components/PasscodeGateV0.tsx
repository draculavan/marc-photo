import { useState, type FormEvent } from "react";
import { isAbortError, isUnauthorizedError, verifyPasscode } from "../api/client";
import { CornerScrew } from "./HardwareBezel";
import { ApertureIcon } from "./Icons";

export interface PasscodeGateV0Props {
  initialNotice?: string | null;
  onUnlocked: () => void;
}

export function PasscodeGateV0({
  initialNotice = null,
  onUnlocked,
}: PasscodeGateV0Props) {
  const [passcode, setPasscode] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialNotice);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = passcode.trim();
    if (!trimmed || submitting) {
      if (!trimmed) {
        setErrorMessage("请输入暗房口令");
      }
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);

    try {
      await verifyPasscode(trimmed);
      onUnlocked();
    } catch (err) {
      if (isAbortError(err)) return;
      if (isUnauthorizedError(err)) {
        setErrorMessage("口令未通过校验，请核对后重试");
      } else {
        setErrorMessage(
          err instanceof Error && err.message
            ? err.message
            : "暗房连接失败，请检查网络"
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="darkroom-shell relative flex-1 items-center justify-center px-5 py-8">
      {/* Optical viewfinder corner reticles */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-4 sm:inset-8"
      >
        <span className="absolute left-0 top-0 h-4 w-4 border-l border-t border-[var(--accent-amber)]/35" />
        <span className="absolute right-0 top-0 h-4 w-4 border-r border-t border-[var(--accent-amber)]/35" />
        <span className="absolute bottom-0 left-0 h-4 w-4 border-b border-l border-[var(--accent-amber)]/35" />
        <span className="absolute bottom-0 right-0 h-4 w-4 border-b border-r border-[var(--accent-amber)]/35" />
      </div>

      <section
        aria-label="暗房口令门禁"
        className="leica-bezel-frame relative w-full max-w-[366px] rounded-[8px] p-6"
      >
        <CornerScrew className="absolute left-2.5 top-2.5" />
        <CornerScrew className="absolute right-2.5 top-2.5" />
        <CornerScrew className="absolute bottom-2.5 left-2.5" />
        <CornerScrew className="absolute bottom-2.5 right-2.5" />

        {/* Top optical barrel inscription */}
        <header className="mb-6 flex items-center justify-between border-b border-[#25252C] pb-4">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="leica-led-red inline-block h-2.5 w-2.5 rounded-full"
            />
            <span className="font-optic text-[11px] font-medium tracking-[0.22em] text-[var(--ink-primary)] uppercase">
              MARC PHOTO · DARKROOM
            </span>
          </div>
          <span className="font-optic rounded-[3px] border border-[var(--accent-amber)]/50 bg-[#251E12] px-1.5 py-0.5 text-[10px] tracking-[0.12em] text-[var(--accent-amber)]">
            V0
          </span>
        </header>

        {/* Optical aperture seal */}
        <div className="mb-6 flex items-center gap-3.5">
          <div
            aria-hidden="true"
            className="leica-oled relative flex h-12 w-12 shrink-0 items-center justify-center rounded-full"
          >
            <ApertureIcon size={24} className="text-[var(--accent-amber)]/90" />
          </div>
          <div>
            <h1 className="text-[16px] font-medium tracking-[0.02em] text-[var(--ink-primary)]">
              暗房口令校验
            </h1>
            <p className="font-optic mt-0.5 text-[10.5px] tracking-[0.08em] text-[var(--ink-muted)]">
              OPTICAL GATE · ZERO CLOUD STORAGE
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-2">
            <label
              htmlFor="darkroom-passcode"
              className="font-optic block text-[10.5px] tracking-[0.14em] text-[var(--ink-muted)] uppercase"
            >
              PASSCODE
            </label>
            <div className="relative flex items-center">
              <input
                id="darkroom-passcode"
                name="passcode"
                type={revealed ? "text" : "password"}
                value={passcode}
                onChange={(e) => {
                  setPasscode(e.target.value);
                  if (errorMessage) setErrorMessage(null);
                }}
                enterKeyHint="go"
                autoComplete="current-password"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="输入暗房访问口令"
                disabled={submitting}
                aria-invalid={errorMessage ? "true" : "false"}
                aria-describedby={errorMessage ? "passcode-error" : undefined}
                className="leica-oled font-optic h-12 w-full rounded-[6px] pl-3.5 pr-11 text-[15px] tracking-[0.08em] text-[var(--ink-primary)] placeholder:font-sans placeholder:text-[13px] placeholder:tracking-normal placeholder:text-[var(--ink-muted)]/70 transition-colors focus:border-[var(--accent-amber)] focus:outline-none disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => setRevealed((prev) => !prev)}
                aria-label={revealed ? "隐藏口令" : "显示口令"}
                aria-pressed={revealed}
                className="absolute right-1.5 flex h-9 w-9 cursor-pointer items-center justify-center rounded-[4px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
              >
                {revealed ? (
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94" />
                    <path d="M9.9 4.24A10.8 10.8 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.88 4.18" />
                    <path d="M1 1l22 22" />
                    <path d="M14.12 14.12a3 3 0 0 1-4.24-4.24" />
                  </svg>
                ) : (
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          {errorMessage ? (
            <div
              id="passcode-error"
              role="alert"
              className="flex items-center gap-2 rounded-[5px] border border-[var(--accent-red)]/55 bg-[var(--accent-red)]/12 px-3 py-2 text-[12.5px] text-[var(--ink-primary)]"
            >
              <span
                aria-hidden="true"
                className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-red)]"
              />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className="leica-ruby-bar flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-[6px] px-4 text-[14px] font-medium tracking-[0.06em] text-[var(--ink-primary)] transition-opacity hover:opacity-92 active:opacity-85 disabled:cursor-not-allowed disabled:opacity-55"
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-[var(--ink-primary)]/90"
            />
            <span>{submitting ? "校准暗房…" : "解锁暗房"}</span>
          </button>
        </form>

        <footer className="mt-6 flex items-center justify-between border-t border-[#25252C] pt-3.5">
          <span className="font-optic text-[10px] tracking-[0.14em] text-[var(--ink-muted)]">
            35MM · FILM · DIGITAL
          </span>
          <span className="font-optic text-[10px] tracking-[0.14em] text-[var(--ink-muted)]">
            LOCAL EXIF INTACT
          </span>
        </footer>
      </section>
    </main>
  );
}
