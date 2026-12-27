import type { BrowserQualityMode } from "@cp/shared/browserStream";

const SLOW_MS = 800;
const FAST_MS = 300;
const SLOW_ANSWERS = 2;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 300_000;

/**
 * Low quality on cellular, or when answers get stuck behind pictures. Answers
 * travel in the same line as the pictures, so a slow answer means a full line.
 */
export class LineSpeed {
  cellular = false;
  #slow = false;
  #slowAnswers = 0;
  #fastSince: number | null = null;
  #wait = FIRST_WAIT_MS;

  get mode(): BrowserQualityMode {
    return this.cellular || this.#slow ? "low" : "normal";
  }

  answered(delayMs: number, now: number): void {
    if (delayMs > SLOW_MS) {
      this.#fastSince = null;
      this.#slowAnswers += 1;
      if (this.#slowAnswers < SLOW_ANSWERS || this.#slow) return;
      this.#slow = true;
      return;
    }
    this.#slowAnswers = 0;
    if (!this.#slow) return;
    if (delayMs > FAST_MS) this.#fastSince = null;
    else this.#fastSince ??= now;
    if (this.#fastSince === null || now - this.#fastSince < this.#wait) return;
    this.#slow = false;
    this.#fastSince = null;
    // Each return to normal that did not last makes the next one slower.
    this.#wait = Math.min(this.#wait * 2, LONGEST_WAIT_MS);
  }
}
