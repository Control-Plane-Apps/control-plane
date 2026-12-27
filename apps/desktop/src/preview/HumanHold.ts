/**
 * When a person uses a tab, agent actions wait for them to finish.
 *
 * Pure state for one tab. The preview manager records input and page changes
 * here, and asks `phase` before it lets an agent act or look at the page.
 */
export const HUMAN_HOLD_MS = 10_000;
export const SECRET_HOLD_MS = 120_000;

export interface HumanHold {
  readonly lastInputAt: number;
  /** The document was replaced since the last input, so its fields are gone. */
  readonly pageChanged: boolean;
  /** The last look at the focused field found a password or one-time code. */
  readonly secret: boolean;
}

/**
 * `hold` waits whatever has focus, `check` waits only while the focused field
 * holds a secret, and `free` lets the agent go on.
 */
export type HumanHoldPhase = "hold" | "check" | "free";

export const recordHumanInput = (previous: HumanHold | undefined, now: number): HumanHold => ({
  lastInputAt: Math.max(now, previous?.lastInputAt ?? 0),
  pageChanged: false,
  secret: previous !== undefined && !previous.pageChanged && previous.secret,
});

export const recordPageChange = (hold: HumanHold): HumanHold => ({
  ...hold,
  pageChanged: true,
  secret: false,
});

export const humanHoldPhase = (hold: HumanHold | undefined, now: number): HumanHoldPhase => {
  if (hold === undefined) return "free";
  const elapsed = now - hold.lastInputAt;
  if (elapsed < HUMAN_HOLD_MS) return "hold";
  return !hold.pageChanged && elapsed < SECRET_HOLD_MS ? "check" : "free";
};

/** When an agent may go on, unless the person acts again. */
export const humanHoldEndsAt = (hold: HumanHold): number =>
  hold.lastInputAt + (hold.secret && !hold.pageChanged ? SECRET_HOLD_MS : HUMAN_HOLD_MS);

export interface FocusedFieldReport {
  /** Focus is inside a nested frame, whose own document knows the field. */
  readonly nested: boolean;
  readonly secret: boolean;
  /** Trusted keys and clicks this document has received, counted by Chromium. */
  readonly inputCount: number;
}

export const isFocusedFieldReport = (value: unknown): value is FocusedFieldReport =>
  typeof value === "object" &&
  value !== null &&
  "nested" in value &&
  typeof value.nested === "boolean" &&
  "secret" in value &&
  typeof value.secret === "boolean" &&
  "inputCount" in value &&
  typeof value.inputCount === "number";

/**
 * Runs in the page. Reports what kind of field has focus, never its content.
 * One-time codes are often a row of single character boxes without any
 * autocomplete hint, so those count too.
 */
export const FOCUSED_FIELD_EXPRESSION = `(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const counts = performance.eventCounts;
  const inputCount = (counts?.get("keydown") ?? 0) + (counts?.get("pointerdown") ?? 0);
  const tag = element?.tagName;
  if (tag === "IFRAME" || tag === "FRAME") return { nested: true, secret: false, inputCount };
  if (tag !== "INPUT" && tag !== "TEXTAREA") return { nested: false, secret: false, inputCount };
  const hints = [element.name, element.id, element.getAttribute("autocomplete"),
    element.getAttribute("aria-label"), element.getAttribute("placeholder")].join(" ");
  const secret =
    element.type === "password" ||
    /\\b(current-password|new-password|one-time-code)\\b/i.test(element.getAttribute("autocomplete") ?? "") ||
    /passw|passcode|(^|[^a-z])(otp|totp|mfa|2fa|pin|cvc|cvv)([^a-z]|$)|one[-_ ]?time|(verif|auth|secur|login|access|sms)\\w*[-_ ]?code/i.test(hints) ||
    (tag === "INPUT" && element.maxLength === 1);
  return { nested: false, secret, inputCount };
})()`;
