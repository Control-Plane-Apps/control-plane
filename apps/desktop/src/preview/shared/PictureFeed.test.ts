// @effect-diagnostics globalTimers:off globalDate:off -- Plays Chromium's frames, whose times are wall clock times.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPictureFeed, jpegWidth, type TabPicture } from "./PictureFeed.ts";

/** The start of a JPEG file, which is all the feed reads. */
const jpeg = (width: number, content = "") =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 100, width >> 8, width & 255, 3, 0, 0]),
    Buffer.from(content),
  ]);

const setup = (page = { width: 900, height: 600 }) => {
  const pictures: Array<TabPicture> = [];
  let seq = 0;
  let sharpContent = "sharp";
  let finishCapture: (() => void) | null = null;
  let holdCapture = false;
  let onCapture = () => {};
  const onResize = vi.fn();
  const sent: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const send = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, params });
    if (method === "Runtime.evaluate") return { result: { value: [page.width, page.height] } };
    if (method !== "Page.captureScreenshot") return {};
    onCapture();
    if (holdCapture) await new Promise<void>((resolve) => (finishCapture = resolve));
    const { width, scale } = params!["clip"] as { width: number; scale: number };
    return { data: jpeg(width * scale, sharpContent).toString("base64") };
  };
  const feed = createPictureFeed({
    send,
    deliver: (picture) => pictures.push(picture),
    nextSeq: () => (seq += 1),
    zoom: () => 1,
    sharpScale: () => 2,
    onResize,
  });
  let sessionId = 0;
  return {
    feed,
    pictures,
    page,
    onResize,
    sent,
    count: (method: string) => sent.filter((call) => call.method === method).length,
    setSharp: (content: string) => (sharpContent = content),
    onCapture: (listener: () => void) => (onCapture = listener),
    holdCapture: () => (holdCapture = true),
    finishCapture: () => {
      holdCapture = false;
      finishCapture?.();
    },
    frame: (content: string, at = Date.now()) =>
      feed.frame({
        data: jpeg(page.width, content).toString("base64"),
        sessionId: (sessionId += 1),
        metadata: { deviceWidth: page.width, deviceHeight: page.height, timestamp: at / 1000 },
      }),
  };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("pictures of a watched page", () => {
  it("sends ordinary pictures while the page moves and one sharp picture once it is still", async () => {
    const { feed, pictures, frame } = setup();
    await feed.start("normal");
    frame("a");
    await vi.advanceTimersByTimeAsync(100);
    frame("b");
    feed.acknowledged();
    feed.acknowledged();
    await vi.advanceTimersByTimeAsync(250);
    expect(pictures.map((picture) => picture.quality)).toEqual(["normal", "normal"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pictures.map(({ quality, scale, seq }) => [quality, scale, seq])).toEqual([
      ["normal", 1, 1],
      ["normal", 1, 2],
      ["sharp", 2, 3],
    ]);
  });

  it("keeps two pictures on the way and only the newest one waiting", async () => {
    const { feed, pictures, frame, count } = setup();
    await feed.start("normal");
    for (const content of ["a", "b", "c", "d", "e"]) {
      frame(content);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(pictures.map((picture) => picture.seq)).toEqual([1, 2]);
    const acknowledgedFrames = count("Page.screencastFrameAck");
    await vi.advanceTimersByTimeAsync(5_000);
    // Chromium makes no new frame until the reader catches up.
    expect(count("Page.screencastFrameAck")).toBe(acknowledgedFrames);
    expect(acknowledgedFrames).toBeLessThan(5);

    feed.acknowledged();
    expect(pictures.at(-1)?.jpeg.toString("latin1")).toContain("e");
    expect(pictures).toHaveLength(3);
  });

  it("asks for frames more slowly in low mode", async () => {
    const acksIn = async (mode: "normal" | "low") => {
      const { feed, frame, count, sent } = setup();
      await feed.start(mode);
      for (let index = 0; index < 100; index += 1) {
        frame(String(index));
        feed.acknowledged();
        await vi.advanceTimersByTimeAsync(10);
      }
      const cast = sent.find((call) => call.method === "Page.startScreencast");
      return { acks: count("Page.screencastFrameAck"), quality: cast?.params?.["quality"] };
    };
    const normal = await acksIn("normal");
    const low = await acksIn("low");
    expect(normal.acks).toBeGreaterThanOrEqual(14);
    expect(normal.acks).toBeLessThanOrEqual(16);
    expect(low.acks).toBeGreaterThanOrEqual(7);
    expect(low.acks).toBeLessThanOrEqual(9);
    expect(Number(low.quality)).toBeLessThan(Number(normal.quality));
  });

  it("does not take its own sharp picture for a change", async () => {
    const { feed, pictures, frame, count, onCapture } = setup();
    // Chromium repaints for a capture and again after it.
    onCapture(() => {
      frame("repaint");
      setTimeout(() => frame("second repaint"), 20);
    });
    await feed.start("normal");
    frame("a");
    for (let second = 0; second < 20; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      feed.acknowledged();
      feed.acknowledged();
    }
    expect(pictures.map((picture) => picture.quality)).toEqual(["normal", "sharp"]);
    expect(count("Page.captureScreenshot")).toBeLessThanOrEqual(3);
  });

  it("shows a change that comes right after a person acted", async () => {
    const { feed, pictures, frame } = setup();
    await feed.start("normal");
    frame("a");
    await vi.advanceTimersByTimeAsync(320);
    feed.acknowledged();
    feed.acknowledged();
    feed.expectChange();
    frame("typed");
    expect(pictures.at(-1)?.jpeg.toString("latin1")).toContain("typed");
  });

  it("stays sharp while a text cursor blinks, and shows every state of it", async () => {
    const { feed, pictures, frame, setSharp } = setup();
    await feed.start("normal");
    for (let blink = 0; blink < 40; blink += 1) {
      const cursor = blink % 2 === 0 ? "off" : "on";
      setSharp(`sharp ${cursor}`);
      frame(cursor);
      await vi.advanceTimersByTimeAsync(500);
      feed.acknowledged();
      feed.acknowledged();
    }
    expect(pictures[0]?.quality).toBe("normal");
    expect(pictures.slice(1).every(({ quality }) => quality === "sharp")).toBe(true);
    const shown = pictures.slice(1).map(({ jpeg }) => jpeg.toString("latin1").slice(-2));
    expect(new Set(shown).size).toBe(2);
    expect(pictures.length).toBeLessThanOrEqual(41);
  });

  it("shows a page that starts to move with its second change", async () => {
    const { feed, pictures, frame } = setup();
    await feed.start("normal");
    frame("a");
    await vi.advanceTimersByTimeAsync(2_000);
    feed.acknowledged();
    feed.acknowledged();
    expect(pictures.at(-1)?.quality).toBe("sharp");
    frame("b");
    await vi.advanceTimersByTimeAsync(100);
    frame("c");
    expect(pictures.at(-1)?.jpeg.toString("latin1")).toContain("c");
  });

  it("raises the view when the page changes size, and drops the waiting picture", async () => {
    const { feed, pictures, page, frame, onResize } = setup();
    await feed.start("normal");
    frame("a");
    frame("b");
    frame("old size");
    expect(feed.view).toBe(0);
    page.width = 1100;
    frame("new size");
    expect(feed.view).toBe(1);
    expect(onResize).toHaveBeenCalledOnce();
    feed.acknowledged();
    expect(pictures.at(-1)).toMatchObject({ view: 1, width: 1100 });
  });

  it("measures the page before a sharp picture, because frames can miss a resize", async () => {
    const { feed, pictures, page, frame } = setup();
    await feed.start("normal");
    frame("a");
    page.width = 700;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pictures.at(-1)).toMatchObject({ quality: "sharp", width: 700, view: 1, scale: 2 });
  });

  it("drops frames painted before a new page and a sharp picture of the old one", async () => {
    const { feed, pictures, frame, holdCapture, finishCapture } = setup();
    await feed.start("normal");
    frame("a");
    holdCapture();
    await vi.advanceTimersByTimeAsync(320);
    feed.pageChanged();
    finishCapture();
    await vi.advanceTimersByTimeAsync(0);
    frame("late frame of the old page", Date.now() - 50);
    expect(pictures).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    frame("new page");
    expect(pictures.at(-1)).toMatchObject({ view: 1, quality: "normal" });
  });

  it("stops for good, also when a sharp picture is still being taken", async () => {
    const { feed, pictures, frame, holdCapture, finishCapture } = setup();
    await feed.start("normal");
    frame("a");
    holdCapture();
    await vi.advanceTimersByTimeAsync(320);
    await feed.stop();
    finishCapture();
    frame("b");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pictures).toHaveLength(1);
  });

  it("still owes a picture to a watcher who comes back during a capture", async () => {
    const { feed, pictures, frame, holdCapture, finishCapture } = setup();
    await feed.start("normal");
    frame("a");
    holdCapture();
    await vi.advanceTimersByTimeAsync(320);
    await feed.stop();
    await feed.start("normal");
    await vi.advanceTimersByTimeAsync(400);
    finishCapture();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pictures.at(-1)?.quality).toBe("sharp");
  });
});

describe("jpegWidth", () => {
  it("reads the width and answers null for anything else", () => {
    expect(jpegWidth(jpeg(1234))).toBe(1234);
    expect(jpegWidth(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(jpegWidth(Buffer.from("not a picture at all"))).toBeNull();
  });
});
