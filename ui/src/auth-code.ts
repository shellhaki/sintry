/**
 * Pure logic for the 6-digit sign-in code pop-up.
 * State is a fixed-length array of single digits ("" = empty).
 * The modal auto-submits the moment isCompleteCode() flips true,
 * whether the last digit was typed or the whole code was pasted.
 */
export const CODE_LENGTH = 6;
export const RESEND_COOLDOWN_SECONDS = 30;

export type CodeState = string[];

export function emptyCode(): CodeState {
  return Array.from({ length: CODE_LENGTH }, () => "");
}

export function codeValue(state: CodeState): string {
  return state.join("");
}

export function isCompleteCode(state: CodeState): boolean {
  return state.length === CODE_LENGTH && state.every((d) => /^\d$/.test(d));
}

/** Set one box. Non-digits are ignored; leading zeros are kept. */
export function applyDigit(state: CodeState, index: number, digit: string): CodeState {
  if (!/^\d$/.test(digit) || index < 0 || index >= CODE_LENGTH) return state;
  const next = [...state];
  next[index] = digit;
  return next;
}

/**
 * Paste: pull every digit out of the pasted text ("Your code is 123456.",
 * "12-34-56") and fill from the focused box, capped at CODE_LENGTH.
 */
export function applyPaste(state: CodeState, index: number, text: string): CodeState {
  const digits = text.replace(/\D/g, "");
  if (!digits) return state;
  const next = [...state];
  let at = Math.max(0, Math.min(index, CODE_LENGTH - 1));
  for (const digit of digits) {
    if (at >= CODE_LENGTH) break;
    next[at] = digit;
    at += 1;
  }
  return next;
}

/**
 * Backspace: clear the current box if it has a digit, otherwise clear
 * the previous box (the caller moves focus to match).
 */
export function applyBackspace(state: CodeState, index: number): CodeState {
  const next = [...state];
  if (next[index]) next[index] = "";
  else if (index > 0) next[index - 1] = "";
  return next;
}

/** Seconds left before "Resend code" re-enables; floors at 0. */
export function resendRemainingSeconds(
  sentAtMs: number,
  nowMs: number,
  cooldownSeconds: number = RESEND_COOLDOWN_SECONDS,
): number {
  const elapsed = Math.floor((nowMs - sentAtMs) / 1000);
  return Math.max(0, cooldownSeconds - elapsed);
}
