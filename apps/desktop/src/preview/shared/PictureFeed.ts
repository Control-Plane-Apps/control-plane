// @effect-diagnostics globalTimers:off globalDate:off -- Driven by Chromium events, whose times are wall clock times.
import * as NodeCrypto from "node:crypto";

export type PictureMode = "normal" | "low";

export interface TabPicture {
  readonly jpeg: Buffer;
  /** Rises with every picture of the tab. */
  readonly seq: number;
  /** Rises when the page is replaced or changes size. */
  readonly view: number;
  /** Page size in CSS pixels. */
  readonly width: number;
  readonly height: number;
  /** Picture pixels for each CSS pixel. */
  readonly scale: number;
  readonly quality: PictureMode | "sharp";
}

/** Pictures handed over but not yet acknowledged. Newer ones replace a waiting one. */
export const PICTURES_IN_FLIGHT = 2;
const CAST = {
  normal: { quality: 65, intervalMs: 1000 / 15 },
  low: { quality: 40, intervalMs: 1000 / 8 },
} as const;
const SHARP_QUALITY = 85;
/** Nothing changed for this long: the page is still. */
const STILL_MS = 300;
/** A page with a ticking clock gets at most one sharp picture in this time. */
const SHARP_EVERY_MS = 1_000;
/** Taking a sharp picture makes Chromium repaint, which looks like a change. */
const ECHO_MS = 120;
const CAPTURE_TIMEOUT_MS = 3_000;
/** Below this width a page is a phone layout, which needs the extra pixels. */
const NARROW_VIEW = 600;

export interface PictureFeedOptions {
  readonly send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  readonly deliver: (picture: TabPicture) => void;
  readonly nextSeq: () => number;
  readonly zoom: () => number;
  /** How far a picture may be enlarged beyond the page's own size, 1 or more. */
  readonly sharpScale: (view: { readonly width: number; readonly height: number }) => number;
  /** The page changed size, so older positions no longer fit. */
  readonly onResize: () => void;
}

interface FrameMetadata {
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly timestamp: number;
}

const readFrame = (params: Record<string, unknown>) => {
  const { data, metadata, sessionId } = params;
  if (typeof data !== "string" || typeof sessionId !== "number") return null;
  if (typeof metadata !== "object" || metadata === null) return null;
  const { deviceWidth, deviceHeight, timestamp } = metadata as Partial<FrameMetadata>;
  if (!deviceWidth || !deviceHeight) return null;
  return { data, sessionId, width: deviceWidth, height: deviceHeight, timestamp: timestamp ?? 0 };
};

const digest = (data: string) => NodeCrypto.createHash("sha1").update(data).digest("base64");

/**
 * Turns a page into a stream of pictures: ordinary ones while it moves and one
 * sharp picture once it is still. A slow reader slows the capture, because
 * Chromium only makes the next frame after an acknowledgement.
 */
export const createPictureFeed = (options: PictureFeedOptions) => {
  let mode: PictureMode = "normal";
  let running = false;
  /** Rises on every start and stop, so late answers of an earlier run are dropped. */
  let run = 0;
  let view = 0;
  /** Frames painted before this moment show the previous page. */
  let pageChangedAt = 0;
  /** View size in device independent pixels, zoom included. */
  let size: { readonly width: number; readonly height: number; readonly zoom: number } | null =
    null;
  let castScale = 1;

  let inFlight = 0;
  let waiting: TabPicture | null = null;
  let last: { readonly hash: string; readonly sharp: boolean } | null = null;

  let heldAcks: Array<number> = [];
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let nextAckAt = 0;

  let stillTimer: ReturnType<typeof setTimeout> | undefined;
  let capturing = false;
  let changeExpected = false;
  let sharpWanted = false;
  let sharpAt = Number.NEGATIVE_INFINITY;
  let echoUntil = Number.NEGATIVE_INFINITY;
  let echoes: Array<string> = [];
  let unknownEchoes: Array<string> = [];

  const hasRoom = () => inFlight < PICTURES_IN_FLIGHT;

  const pumpAcks = () => {
    if (ackTimer !== undefined || heldAcks.length === 0 || !hasRoom()) return;
    const wait = Math.max(0, nextAckAt - performance.now());
    if (wait > 0) {
      ackTimer = setTimeout(() => {
        ackTimer = undefined;
        pumpAcks();
      }, wait);
      return;
    }
    nextAckAt = performance.now() + CAST[mode].intervalMs;
    const sessionId = heldAcks.shift();
    void options.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    pumpAcks();
  };

  const offer = (picture: TabPicture, hash: string) => {
    last = { hash, sharp: picture.quality === "sharp" };
    if (!hasRoom()) {
      waiting = picture;
      return;
    }
    inFlight += 1;
    options.deliver(picture);
  };

  const scheduleStill = () => {
    clearTimeout(stillTimer);
    const wait = Math.max(STILL_MS, sharpAt + SHARP_EVERY_MS - performance.now());
    stillTimer = setTimeout(() => void takeSharp(), wait);
  };

  const takeSharp = async () => {
    if (!running || size === null) return;
    // Waits for the reader, so the sharp picture is of the page as it is then.
    if (capturing || !hasRoom()) {
      sharpWanted = true;
      return;
    }
    sharpWanted = false;
    capturing = true;
    changeExpected = false;
    const startedRun = run;
    const startedView = view;
    const current = size;
    const scale = options.sharpScale(current);
    sharpAt = performance.now();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const captured = await Promise.race([
      options
        .send("Page.captureScreenshot", {
          format: "jpeg",
          quality: SHARP_QUALITY,
          clip: { x: 0, y: 0, width: current.width, height: current.height, scale },
        })
        .catch(() => null),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timeout);
    capturing = false;
    if (!running || run !== startedRun) return;
    if (!changeExpected) echoUntil = performance.now() + ECHO_MS;
    const data =
      typeof captured === "object" && captured !== null && "data" in captured
        ? captured.data
        : null;
    if (typeof data !== "string" || view !== startedView) {
      if (view !== startedView) scheduleStill();
      return;
    }
    const jpeg = Buffer.from(data, "base64");
    const hash = digest(data);
    if (last?.sharp && last.hash === hash) {
      // Nothing changed after all: what looked like a change was our own echo.
      echoes = [...unknownEchoes, ...echoes].slice(0, 8);
      unknownEchoes = [];
      return;
    }
    unknownEchoes = [];
    // The picture's own size tells how many pixels Chromium really used.
    const pixels = jpegWidth(jpeg);
    offer(
      {
        jpeg,
        seq: options.nextSeq(),
        view,
        width: Math.max(1, Math.round(current.width / current.zoom)),
        height: Math.max(1, Math.round(current.height / current.zoom)),
        scale: pixels === null ? scale * current.zoom : (pixels * current.zoom) / current.width,
        quality: "sharp",
      },
      hash,
    );
    if (sharpWanted) scheduleStill();
  };

  const castParams = () => {
    castScale = mode === "normal" && size !== null && size.width <= NARROW_VIEW ? 2 : 1;
    return {
      format: "jpeg",
      quality: CAST[mode].quality,
      ...(size === null
        ? {}
        : { maxWidth: size.width * castScale, maxHeight: size.height * castScale }),
    };
  };

  const startCast = async () => {
    const startedRun = run;
    clearTimeout(ackTimer);
    ackTimer = undefined;
    heldAcks = [];
    if (size === null) {
      const metrics = (await options.send("Page.getLayoutMetrics")) as {
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
      };
      const zoom = options.zoom();
      const width = metrics.cssVisualViewport?.clientWidth;
      const height = metrics.cssVisualViewport?.clientHeight;
      if (width && height && size === null) {
        size = { width: Math.round(width * zoom), height: Math.round(height * zoom), zoom };
      }
      if (run !== startedRun) return;
    }
    await options.send("Page.startScreencast", castParams());
  };

  const restart = () => {
    if (running) void startCast().catch(() => undefined);
  };

  return {
    get view() {
      return view;
    },
    get running() {
      return running;
    },
    /** Page size in CSS pixels, null before the first picture. */
    get page() {
      return size === null
        ? null
        : { width: size.width / size.zoom, height: size.height / size.zoom };
    },
    async start(startMode: PictureMode) {
      run += 1;
      running = true;
      mode = startMode;
      inFlight = 0;
      waiting = null;
      last = null;
      size = null;
      sharpAt = Number.NEGATIVE_INFINITY;
      echoUntil = Number.NEGATIVE_INFINITY;
      await startCast();
      // A page that never paints again still owes one picture.
      if (running) scheduleStill();
    },
    async stop() {
      run += 1;
      running = false;
      waiting = null;
      last = null;
      heldAcks = [];
      echoes = [];
      unknownEchoes = [];
      sharpWanted = false;
      clearTimeout(ackTimer);
      clearTimeout(stillTimer);
      ackTimer = undefined;
      await options.send("Page.stopScreencast").catch(() => undefined);
    },
    setMode(next: PictureMode) {
      if (mode === next) return;
      mode = next;
      restart();
    },
    /** A fresh picture now, for a reader that has none. */
    refresh() {
      last = null;
      echoUntil = Number.NEGATIVE_INFINITY;
      void takeSharp();
    },
    /** A person acted, so what comes next is a real change. */
    expectChange() {
      changeExpected = true;
      echoUntil = Number.NEGATIVE_INFINITY;
      sharpAt = Number.NEGATIVE_INFINITY;
    },
    /** A new document replaced the page. */
    pageChanged() {
      view += 1;
      pageChangedAt = Date.now();
      waiting = null;
      last = null;
      echoUntil = Number.NEGATIVE_INFINITY;
      if (running) scheduleStill();
    },
    /** The reader is done with one picture. */
    acknowledged() {
      if (inFlight === 0) return;
      inFlight -= 1;
      if (waiting !== null) {
        const picture = waiting;
        waiting = null;
        inFlight += 1;
        options.deliver(picture);
      }
      if (!hasRoom()) return;
      // Changes made while nothing could be captured have no frame of their own.
      if (heldAcks.length > 0) scheduleStill();
      if (sharpWanted && !capturing) void takeSharp();
      pumpAcks();
    },
    frame(params: Record<string, unknown>) {
      const frame = readFrame(params);
      if (frame === null) return;
      if (!running) {
        void options
          .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
          .catch(() => undefined);
        return;
      }
      heldAcks.push(frame.sessionId);
      if (frame.timestamp > 0 && frame.timestamp * 1000 < pageChangedAt) {
        pumpAcks();
        return;
      }
      const hash = digest(frame.data);
      if (capturing || performance.now() < echoUntil) {
        if (!echoes.includes(hash) && hash !== last?.hash) {
          unknownEchoes = [hash, ...unknownEchoes].slice(0, 4);
          scheduleStill();
        }
        pumpAcks();
        return;
      }
      const zoom = options.zoom();
      if (size?.width !== frame.width || size.height !== frame.height || size.zoom !== zoom) {
        const known = size !== null;
        size = { width: frame.width, height: frame.height, zoom };
        if (known) {
          view += 1;
          waiting = null;
          options.onResize();
          restart();
        }
      }
      if (last?.hash !== hash) {
        const jpeg = Buffer.from(frame.data, "base64");
        const pixels = jpegWidth(jpeg);
        offer(
          {
            jpeg,
            seq: options.nextSeq(),
            view,
            width: Math.max(1, Math.round(frame.width / zoom)),
            height: Math.max(1, Math.round(frame.height / zoom)),
            scale: ((pixels ?? frame.width * castScale) * zoom) / frame.width,
            quality: mode,
          },
          hash,
        );
        scheduleStill();
      }
      pumpAcks();
    },
  };
};

export type PictureFeed = ReturnType<typeof createPictureFeed>;

/** Width from the JPEG header, null when it is not a complete one. */
export const jpegWidth = (jpeg: Uint8Array): number | null => {
  let offset = 2;
  while (offset + 9 < jpeg.length && jpeg[offset] === 0xff) {
    const marker = jpeg[offset + 1]!;
    // Start of frame, except the markers for tables that share its range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return (jpeg[offset + 7]! << 8) | jpeg[offset + 8]!;
    }
    offset += 2 + ((jpeg[offset + 2]! << 8) | jpeg[offset + 3]!);
  }
  return null;
};
