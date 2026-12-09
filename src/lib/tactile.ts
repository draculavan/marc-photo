let hiddenTickInput: HTMLInputElement | null = null;

function ensureHiddenSwitch(): HTMLInputElement | null {
  if (typeof document === "undefined" || !document.body) {
    return null;
  }
  if (hiddenTickInput && hiddenTickInput.isConnected) {
    return hiddenTickInput;
  }

  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.setAttribute("aria-hidden", "true");
  input.tabIndex = -1;
  input.style.position = "fixed";
  input.style.left = "-9999px";
  input.style.top = "-9999px";
  input.style.width = "1px";
  input.style.height = "1px";
  input.style.opacity = "0";
  input.style.pointerEvents = "none";
  document.body.appendChild(input);
  hiddenTickInput = input;
  return hiddenTickInput;
}

/**
 * Triggers iOS 18 <input type="checkbox" switch> tactile feedback safely
 * without throwing on desktop Chromium or browsers lacking switch haptics.
 */
export function triggerTactileTick(switchEl?: HTMLInputElement | null): void {
  try {
    // Never mutate a controlled React <input type="checkbox" switch>'s .checked property;
    // the user's native tap on the switch already fires iOS 18 switch haptics.
    if (switchEl) return;
    const target = ensureHiddenSwitch();
    if (!target) return;
    target.checked = !target.checked;
  } catch {
    // Ignore unsupported DOM/haptic environments
  }
}
