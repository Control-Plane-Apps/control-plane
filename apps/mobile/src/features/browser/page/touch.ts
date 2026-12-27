/**
 * Touch on the picture. A tap clicks, a long press right-clicks, one finger
 * scrolls the page, two fingers zoom and move only the picture on this device.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}

const MAX_ZOOM = 5;
const TAP_MOVES = 10;
const LONG_PRESS_MS = 500;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_APART = 28;
/** Speed left after one 60 Hz frame of gliding, close to iOS scrolling. */
const GLIDE_KEEP = 0.95;
const GLIDE_STOPS = 0.03;
const FRAME_MS = 1000 / 60;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Where the page's picture sits on the screen. All lengths in the web view's CSS pixels. */
export class PictureView {
  zoom = 1;
  left = 0;
  top = 0;
  #stage = { width: 1, height: 1 };
  #page = { width: 1, height: 1 };

  setStage(width: number, height: number): void {
    this.#stage = { width: Math.max(1, width), height: Math.max(1, height) };
    this.#settle();
  }

  get stage(): { readonly width: number; readonly height: number } {
    return this.#stage;
  }

  setPage(width: number, height: number): void {
    if (width === this.#page.width && height === this.#page.height) return;
    this.#page = { width, height };
    this.zoom = 1;
    this.#settle();
  }

  /** Screen length of one page pixel. */
  get scale(): number {
    const { width, height } = this.#page;
    return Math.min(this.#stage.width / width, this.#stage.height / height) * this.zoom;
  }

  get width(): number {
    return this.#page.width * this.scale;
  }

  get height(): number {
    return this.#page.height * this.scale;
  }

  /** null outside the page. */
  toPage(point: Point): Point | null {
    const x = (point.x - this.left) / this.scale;
    const y = (point.y - this.top) / this.scale;
    if (x < 0 || y < 0 || x >= this.#page.width || y >= this.#page.height) return null;
    return { x, y };
  }

  zoomBy(factor: number, center: Point): void {
    const before = this.scale;
    this.zoom = clamp(this.zoom * factor, 1, MAX_ZOOM);
    const change = this.scale / before;
    this.left = center.x - (center.x - this.left) * change;
    this.top = center.y - (center.y - this.top) * change;
    this.#settle();
  }

  /** Moves a zoomed picture and returns what is left over, for the page to scroll. */
  pan(dx: number, dy: number): Point {
    const { left, top } = this;
    this.left += dx;
    this.top += dy;
    this.#settle();
    return { x: dx - (this.left - left), y: dy - (this.top - top) };
  }

  /** Brings a field above the keyboard: `bottom` is the height still visible. */
  reveal(area: { y: number; height: number }, bottom: number): number {
    const lower = this.top + (area.y + area.height) * this.scale + 16;
    return Math.max(0, Math.min(lower - bottom, this.top + area.y * this.scale - 8));
  }

  #settle(): void {
    const roomX = this.#stage.width - this.width;
    const roomY = this.#stage.height - this.height;
    this.left = roomX >= 0 ? roomX / 2 : clamp(this.left, roomX, 0);
    // A short picture stays at the top, where the keyboard never covers it.
    this.top = roomY >= 0 ? 0 : clamp(this.top, roomY, 0);
  }
}

export interface TouchActions {
  readonly tap: (at: Point, clickCount: number) => void;
  readonly longPress: (at: Point) => void;
  /** Finger movement in screen pixels. `start` is where the finger first touched. */
  readonly drag: (start: Point, dx: number, dy: number) => void;
  readonly pinch: (factor: number, center: Point, dx: number, dy: number) => void;
}

type Gesture =
  | { readonly kind: "none" }
  | { readonly kind: "press"; readonly start: Point; readonly since: number }
  | { readonly kind: "drag"; readonly start: Point; last: Point; at: number }
  | { readonly kind: "pinch"; last: { readonly center: Point; readonly apart: number } }
  /** Wait until every finger is up. */
  | { readonly kind: "done" };

const between = (a: Point, b: Point) => ({
  center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
});

/** Feed it the fingers on the picture and the time. Call `frame` while `isMoving`. */
export class TouchReader {
  readonly #actions: TouchActions;
  #gesture: Gesture = { kind: "none" };
  #speed: Point = { x: 0, y: 0 };
  #glide: { readonly start: Point; at: number } | null = null;
  #lastTap: { readonly at: Point; readonly time: number; readonly count: number } | null = null;

  constructor(actions: TouchActions) {
    this.#actions = actions;
  }

  /** True while time alone can cause something: a long press or gliding. */
  get isMoving(): boolean {
    return this.#gesture.kind === "press" || this.#glide !== null;
  }

  down(fingers: ReadonlyArray<Point>, now: number): void {
    const [first, second] = fingers;
    const wasGliding = this.#glide !== null;
    this.#glide = null;
    if (!first) return;
    if (second) {
      this.#gesture =
        fingers.length === 2 ? { kind: "pinch", last: between(first, second) } : { kind: "done" };
      return;
    }
    // The touch that stops a glide does not click.
    this.#gesture = wasGliding
      ? { kind: "drag", start: first, last: first, at: now }
      : { kind: "press", start: first, since: now };
    this.#speed = { x: 0, y: 0 };
  }

  move(fingers: ReadonlyArray<Point>, now: number): void {
    const [first, second] = fingers;
    if (!first) return;
    if (this.#gesture.kind === "pinch") {
      if (!second) return;
      const next = between(first, second);
      const { center, apart } = this.#gesture.last;
      this.#gesture.last = next;
      this.#actions.pinch(
        next.apart / apart,
        next.center,
        next.center.x - center.x,
        next.center.y - center.y,
      );
      return;
    }
    if (this.#gesture.kind === "press") {
      const { start, since } = this.#gesture;
      if (Math.hypot(first.x - start.x, first.y - start.y) < TAP_MOVES) return;
      this.#gesture = { kind: "drag", start, last: start, at: since };
    }
    if (this.#gesture.kind !== "drag") return;
    const { start, last, at } = this.#gesture;
    const dx = first.x - last.x;
    const dy = first.y - last.y;
    const passed = Math.max(1, now - at);
    // Weigh recent movement more, so a stop before letting go does not glide.
    const weight = Math.min(1, passed / 50);
    this.#speed = {
      x: this.#speed.x * (1 - weight) + (dx / passed) * weight,
      y: this.#speed.y * (1 - weight) + (dy / passed) * weight,
    };
    this.#gesture.last = first;
    this.#gesture.at = now;
    this.#actions.drag(start, dx, dy);
  }

  up(remaining: ReadonlyArray<Point>, now: number): void {
    const gesture = this.#gesture;
    if (remaining.length > 0) {
      this.#gesture = { kind: "done" };
      return;
    }
    this.#gesture = { kind: "none" };
    if (gesture.kind === "press") {
      const last = this.#lastTap;
      const again =
        last !== null &&
        now - last.time < DOUBLE_TAP_MS &&
        Math.hypot(last.at.x - gesture.start.x, last.at.y - gesture.start.y) < DOUBLE_TAP_APART;
      const count = again ? (last.count % 3) + 1 : 1;
      this.#lastTap = { at: gesture.start, time: now, count };
      this.#actions.tap(gesture.start, count);
    }
    if (gesture.kind === "drag" && now - gesture.at < 60) {
      if (Math.hypot(this.#speed.x, this.#speed.y) > GLIDE_STOPS * 3) {
        this.#glide = { start: gesture.start, at: now };
      }
    }
  }

  /** The system took the touch away, or the page changed under it. */
  cancel(): void {
    this.#gesture = { kind: "none" };
    this.#glide = null;
  }

  frame(now: number): void {
    if (this.#gesture.kind === "press" && now - this.#gesture.since >= LONG_PRESS_MS) {
      const { start } = this.#gesture;
      this.#gesture = { kind: "done" };
      this.#actions.longPress(start);
    }
    if (!this.#glide) return;
    const passed = Math.min(100, now - this.#glide.at);
    this.#glide.at = now;
    const keep = GLIDE_KEEP ** (passed / FRAME_MS);
    this.#speed = { x: this.#speed.x * keep, y: this.#speed.y * keep };
    const { start } = this.#glide;
    if (Math.hypot(this.#speed.x, this.#speed.y) < GLIDE_STOPS) this.#glide = null;
    else this.#actions.drag(start, this.#speed.x * passed, this.#speed.y * passed);
  }
}
