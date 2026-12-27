import type { BrowserPictureDetails, BrowserStreamBinary } from "@cp/shared/browserStream";

export type Picture = BrowserStreamBinary<BrowserPictureDetails>;

/**
 * Draws the newest picture and skips the rest. Every picture is acknowledged
 * exactly once, when it was drawn or skipped, so the sender keeps going.
 */
export class PictureQueue {
  #lastSeq = -1;
  #busy = false;
  #waiting: Picture | null = null;
  /** Raised by `reset`, so a picture still decoding is not drawn afterwards. */
  #round = 0;
  readonly #draw: (picture: Picture, isCurrent: () => boolean) => Promise<void>;
  readonly #acknowledge: (details: BrowserPictureDetails) => void;

  constructor(
    draw: (picture: Picture, isCurrent: () => boolean) => Promise<void>,
    acknowledge: (details: BrowserPictureDetails) => void,
  ) {
    this.#draw = draw;
    this.#acknowledge = acknowledge;
  }

  add(picture: Picture): void {
    if (picture.details.seq <= this.#lastSeq) return this.#acknowledge(picture.details);
    this.#lastSeq = picture.details.seq;
    if (this.#waiting) this.#acknowledge(this.#waiting.details);
    this.#waiting = picture;
    void this.#run();
  }

  /** After another tab or a new connection: numbers start again, old pictures are forgotten. */
  reset(): void {
    this.#round += 1;
    this.#lastSeq = -1;
    this.#waiting = null;
  }

  async #run(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    while (this.#waiting) {
      const picture = this.#waiting;
      const round = this.#round;
      this.#waiting = null;
      try {
        await this.#draw(picture, () => round === this.#round);
      } catch {
        // A picture that cannot be decoded is skipped like any other.
      }
      if (round === this.#round) this.#acknowledge(picture.details);
    }
    this.#busy = false;
  }
}
