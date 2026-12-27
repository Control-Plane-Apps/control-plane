import * as NodeUtil from "node:util";

import { describe, expect, it } from "vite-plus/test";

import {
  SAMPLE_TAB_ID,
  SAMPLE_TARGETS,
  sampleForOwner,
  sampleForViewer,
  samplePicture,
  startFakeStream,
} from "../testing/browserStream.ts";
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_LIMITS,
  BrowserStreamFormatError,
  agreeOnFeatures,
  agreeOnVersion,
  closeReasonOf,
  decodeBinary,
  encodeBinary,
  ownerToServer,
  sensitive,
  serverToOwner,
  serverToViewer,
  viewerToServer,
} from "./index.ts";

const MARKER = "marker-7f3a-secret";
const problemOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof BrowserStreamFormatError) return error.problem;
    throw error;
  }
  return "accepted";
};
/** Element by element comparison in the test runner is slow for whole files. */
const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) =>
  left !== undefined && Buffer.compare(left, right) === 0;
const allForms = (value: unknown): string =>
  [
    String(value),
    JSON.stringify(value),
    NodeUtil.inspect(value, { depth: 10, showHidden: true }),
    value instanceof Error ? `${value.message} ${value.stack}` : "",
  ].join("\n");

const keyDown = {
  type: "input",
  tabId: "tab-1",
  event: {
    kind: "key",
    phase: "down",
    key: "a",
    code: "KeyA",
    location: 0,
    repeat: false,
    modifiers: 0,
  },
};

describe("text messages", () => {
  it("keeps the version 1 wire form", () => {
    expect(
      viewerToServer.encode({
        type: "input",
        tabId: "tab-1",
        event: { kind: "text", text: sensitive("héllo"), replaceBefore: 2 },
      }),
    ).toBe(
      '{"type":"input","tabId":"tab-1","event":{"kind":"text","text":"héllo","replaceBefore":2}}',
    );
    expect(
      ownerToServer.encode({
        type: "to-viewers",
        threadId: "t",
        viewerId: null,
        message: { type: "cursor", tabId: "tab-1", cursor: "text" },
      }),
    ).toBe(
      '{"type":"to-viewers","threadId":"t","viewerId":null,"message":{"type":"cursor","tabId":"tab-1","cursor":"text"}}',
    );
  });

  it("refuses anything outside the format", () => {
    const decode = (value: unknown) =>
      problemOf(() =>
        viewerToServer.decode(typeof value === "string" ? value : JSON.stringify(value)),
      );
    expect(decode(keyDown)).toBe("accepted");
    expect(decode("{")).toBe("not-json");
    expect(decode("null")).toBe("wrong-type");
    expect(decode({ type: "welcome" })).toBe("unknown-value");
    expect(decode({ type: "constructor" })).toBe("unknown-value");
    expect(decode({ ...keyDown, extra: 1 })).toBe("unexpected-field");
    expect(decode('{"type":"watch","tabId":null,"__proto__":{"a":1}}')).toBe("unexpected-field");
    expect(decode({ type: "watch" })).toBe("missing-field");
    expect(decode({ type: "watch", tabId: "a\u0000b" })).toBe("unknown-value");
    expect(decode({ ...keyDown, event: { ...keyDown.event, modifiers: 16 } })).toBe("out-of-range");
    expect(decode({ ...keyDown, event: { ...keyDown.event, modifiers: 1.5 } })).toBe("wrong-type");
    const paste = (length: number) => ({
      type: "input",
      tabId: "tab-1",
      event: { kind: "paste", text: "x".repeat(length) },
    });
    expect(decode(paste(BROWSER_STREAM_LIMITS.pasteLength))).toBe("accepted");
    expect(decode(paste(BROWSER_STREAM_LIMITS.pasteLength + 1))).toBe("too-long");
    expect(decode(" ".repeat(BROWSER_STREAM_LIMITS.messageLength + 1))).toBe("too-long");
  });

  it("fits the longest paste when every character needs escaping, also when relayed", () => {
    const message = {
      type: "input",
      tabId: "tab-1",
      event: { kind: "paste", text: sensitive("\u0001".repeat(BROWSER_STREAM_LIMITS.pasteLength)) },
    } as const;
    const wire = serverToOwner.encode({
      type: "from-viewer",
      threadId: "t",
      viewerId: "v",
      message,
    });
    expect(problemOf(() => serverToOwner.decode(wire))).toBe("accepted");
  });

  it("applies the limits when sending too", () => {
    expect(
      problemOf(() =>
        viewerToServer.encode({
          type: "input",
          tabId: "tab-1",
          event: {
            kind: "text",
            text: sensitive("x".repeat(BROWSER_STREAM_LIMITS.textLength + 1)),
            replaceBefore: 0,
          },
        }),
      ),
    ).toBe("too-long");
  });

  it("reads a hello from a newer app, but no other message with new fields", () => {
    const hello = {
      type: "hello",
      versions: { min: 1, max: 9 },
      features: ["uploads", "from-the-future"],
      appVersion: "9.0.0",
      platform: "visionos",
      threadId: "t",
      label: "New device",
      quality: "normal",
      addedLater: true,
    };
    const decoded = viewerToServer.decode(JSON.stringify(hello));
    expect(decoded).not.toHaveProperty("addedLater");
    expect(problemOf(() => viewerToServer.decode('{"type":"ping","n":1,"addedLater":true}'))).toBe(
      "unexpected-field",
    );
  });
});

describe("secrets", () => {
  it("never shows typed text, answers or files when a message is printed", () => {
    const messages = [
      { type: "input", tabId: "t", event: { kind: "text", text: MARKER, replaceBefore: 0 } },
      { type: "input", tabId: "t", event: { kind: "paste", text: MARKER } },
      { ...keyDown, event: { ...keyDown.event, key: MARKER, code: MARKER } },
      {
        type: "prompt-answer",
        promptId: "p",
        answer: { kind: "site-login", user: MARKER, password: MARKER },
      },
      {
        type: "prompt-answer",
        promptId: "p",
        answer: { kind: "dialog", accept: true, text: MARKER },
      },
      {
        type: "upload-start",
        transferId: "u",
        promptId: "p",
        name: MARKER,
        mime: "text/plain",
        size: 1,
      },
    ];
    for (const message of messages) {
      const decoded = viewerToServer.decode(JSON.stringify(message));
      expect(allForms(decoded)).not.toContain(MARKER);
      // The real text is still there for the one place that needs it.
      expect(viewerToServer.encode(decoded)).toContain(MARKER);
    }
    const copied = serverToViewer.decode(
      JSON.stringify({ type: "clipboard", requestId: "r", text: MARKER }),
    );
    expect(allForms(copied)).not.toContain(MARKER);
  });

  it("never shows input in an error", () => {
    const broken = [
      MARKER,
      `{"type":"input","text":"${MARKER}"`,
      JSON.stringify({ type: MARKER }),
      JSON.stringify({ type: "watch", tabId: null, [MARKER]: 1 }),
      JSON.stringify({ type: "quality", mode: MARKER }),
      JSON.stringify({
        type: "input",
        tabId: "t",
        event: { kind: "text", text: { value: MARKER }, replaceBefore: 0 },
      }),
      JSON.stringify({
        type: "input",
        tabId: "t",
        event: { kind: "text", text: MARKER.repeat(2000), replaceBefore: 0 },
      }),
    ];
    for (const wire of broken) {
      let caught: unknown;
      try {
        viewerToServer.decode(wire);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowserStreamFormatError);
      expect(allForms(caught)).not.toContain(MARKER);
    }
  });
});

describe("binary messages", () => {
  const picture = samplePicture("signIn", { seq: 1, view: 1 });
  const chunk = (offset: number, length: number, last: boolean) => ({
    details: { type: "file-chunk", transferId: "u", viewerId: null, offset, last } as const,
    bytes: sensitive(new Uint8Array(length)),
  });

  it("carries a picture unchanged", () => {
    const decoded = decodeBinary(encodeBinary(picture));
    expect(decoded.details).toEqual(picture.details);
    expect(decoded.bytes.reveal()).toEqual(picture.bytes.reveal());
  });

  it("refuses damaged, oversized and non-JPEG data", () => {
    const wire = encodeBinary(picture);
    expect(problemOf(() => decodeBinary(new Uint8Array()))).toBe("bad-binary");
    expect(problemOf(() => decodeBinary(wire.slice(0, 20)))).toBe("bad-binary");
    expect(problemOf(() => decodeBinary(Uint8Array.from(wire).fill(9, 2, 3)))).toBe("bad-binary");
    const notJpeg = { ...picture, bytes: sensitive(new TextEncoder().encode("<svg/>")) };
    expect(problemOf(() => encodeBinary(notJpeg))).toBe("bad-binary");
    const { fileChunkBytes, fileBytes } = BROWSER_STREAM_LIMITS;
    expect(problemOf(() => encodeBinary(chunk(0, fileChunkBytes, false)))).toBe("accepted");
    expect(problemOf(() => encodeBinary(chunk(0, fileChunkBytes + 1, false)))).toBe("bad-binary");
    expect(problemOf(() => encodeBinary(chunk(fileBytes, 1, true)))).toBe("bad-binary");
    expect(problemOf(() => encodeBinary(chunk(0, 0, false)))).toBe("bad-binary");
    expect(problemOf(() => encodeBinary(chunk(0, 0, true)))).toBe("accepted");
  });
});

describe("agreement and closing", () => {
  it("picks the newest shared version or says who must update", () => {
    expect(agreeOnVersion({ min: 1, max: 3 }, { min: 2, max: 4 })).toBe(3);
    expect(agreeOnVersion({ min: 1, max: 1 }, { min: 2, max: 4 })).toBe("client-too-old");
    expect(agreeOnVersion({ min: 5, max: 6 }, { min: 2, max: 4 })).toBe("server-too-old");
    expect(agreeOnFeatures(["uploads", "new"], ["new", "uploads", "clipboard"])).toEqual([
      "uploads",
    ]);
  });

  it("has a different close code for every reason", () => {
    const reasons = Object.keys(BROWSER_STREAM_CLOSE) as Array<keyof typeof BROWSER_STREAM_CLOSE>;
    for (const reason of reasons) {
      expect(closeReasonOf(BROWSER_STREAM_CLOSE[reason].code)).toBe(reason);
    }
    expect(closeReasonOf(1006)).toBeNull();
  });
});

describe("sample stream", () => {
  it("decodes in both directions, in time order", () => {
    for (const [steps, decode] of [
      [sampleForViewer(), serverToViewer.decode],
      [sampleForOwner(), serverToOwner.decode],
    ] as const) {
      let before = 0;
      for (const { atMs, data } of steps) {
        expect(atMs).toBeGreaterThanOrEqual(before);
        before = atMs;
        if (typeof data === "string") decode(data);
        else decodeBinary(data);
      }
    }
  });
});

describe("fake owner, server and viewer", () => {
  it("signs in on the sample page and holds the agent in the password field", () => {
    const { owner, join } = startFakeStream();
    const viewer = join();
    expect(viewer.pictures.map((picture) => picture.view)).toEqual([1]);
    viewer.click(SAMPLE_TARGETS.email);
    expect(viewer.latest("control")).toMatchObject({
      controller: { kind: "viewer", viewerId: viewer.viewerId },
      hold: "person",
    });
    viewer.click(SAMPLE_TARGETS.password);
    expect(viewer.latest("focus")?.field).toBe("password");
    viewer.click(SAMPLE_TARGETS.signIn);
    expect(viewer.latest("tabs")?.tabs[0]?.title).toBe("Welcome");
    expect(viewer.pictures.at(-1)?.view).toBe(2);
    // A late click aimed at the old page does nothing.
    const shown = viewer.pictures.length;
    viewer.click(SAMPLE_TARGETS.signIn, 1);
    expect(viewer.pictures).toHaveLength(shown);
    expect(owner.view).toBe(2);
  });

  it("moves control with a click, but only with the button during password entry", () => {
    const { join } = startFakeStream();
    const laptop = join();
    const phone = join({ label: "Sample phone" });
    laptop.click(SAMPLE_TARGETS.email);
    phone.click(SAMPLE_TARGETS.password);
    expect(laptop.latest("control")?.controller).toMatchObject({ label: "Sample phone" });
    laptop.click(SAMPLE_TARGETS.email);
    expect(laptop.latest("failed")?.code).toBe("password-entry");
    expect(laptop.latest("control")?.controller).toMatchObject({ label: "Sample phone" });
    laptop.send({ type: "take-control", tabId: SAMPLE_TAB_ID });
    expect(phone.latest("control")?.controller).toMatchObject({ label: "Sample laptop" });
  });

  it("keeps only the newest picture for a slow viewer without slowing others", () => {
    const { owner, join } = startFakeStream();
    const slow = join({ acknowledge: false });
    const fast = join();
    const before = fast.pictures.length;
    for (let count = 0; count < 10; count += 1) owner.show();
    expect(slow.pictures).toHaveLength(BROWSER_STREAM_LIMITS.picturesInFlight);
    expect(fast.pictures.length - before).toBe(10);
    slow.acknowledge(slow.pictures[0]?.seq ?? 0);
    expect(slow.pictures.at(-1)?.seq).toBe(fast.pictures.at(-1)?.seq);
  });

  it("stops the owner when its only viewer is slow", () => {
    const { owner, join } = startFakeStream();
    const slow = join({ acknowledge: false });
    for (let count = 0; count < 10; count += 1) owner.show();
    const settled = owner.received.filter((message) => message.type === "picture-ack").length;
    expect(settled).toBeLessThan(BROWSER_STREAM_LIMITS.picturesInFlight + 1);
    for (const { seq } of slow.pictures) slow.acknowledge(seq);
    expect(slow.pictures.at(-1)?.seq).toBeGreaterThan(BROWSER_STREAM_LIMITS.picturesInFlight);
  });

  it("sends low pictures only to viewers that asked for them", () => {
    const { owner, join } = startFakeStream();
    const laptop = join();
    const phone = join({ quality: "low" });
    owner.show("homeScrolledLow", { audience: "low" });
    expect(phone.pictures.at(-1)?.quality).toBe("low");
    expect(laptop.pictures.at(-1)?.quality).toBe("normal");
  });

  it("moves files both ways, larger than one window", () => {
    const { owner, join } = startFakeStream();
    const viewer = join();
    const other = join();
    const { fileChunkBytes, fileChunksInFlight } = BROWSER_STREAM_LIMITS;
    const file = new Uint8Array(fileChunkBytes * (fileChunksInFlight + 2) + 5).map(
      (_, i) => i % 251,
    );
    viewer.click(SAMPLE_TARGETS.email);
    const promptId = owner.ask({ kind: "files", multiple: false, accept: [] });
    const uploadId = viewer.upload(promptId, "boat.bin", file);
    viewer.send({
      type: "prompt-answer",
      promptId,
      answer: { kind: "files", transferIds: [uploadId] },
    });
    expect(sameBytes(owner.uploads.get(uploadId)?.reveal(), file)).toBe(true);
    expect(viewer.latest("prompt-closed")?.promptId).toBe(promptId);

    const downloadId = owner.offerDownload("plan.bin", file);
    viewer.send({ type: "download-accept", transferId: downloadId });
    expect(sameBytes(viewer.downloads.get(downloadId)?.reveal(), file)).toBe(true);
    expect(other.downloads.size).toBe(0);

    const emptyId = owner.offerDownload("empty.bin", new Uint8Array());
    viewer.send({ type: "download-accept", transferId: emptyId });
    expect(viewer.downloads.get(emptyId)?.reveal()).toHaveLength(0);
  });

  it("closes with a clear reason", () => {
    const { server, owner, join } = startFakeStream();
    const revoked = join();
    server.revoke(revoked.viewerId ?? "");
    expect(revoked.closed).toBe("revoked");
    expect(owner.received.at(-1)?.type).toBe("viewer-left");
    expect(join({ versions: { min: 7, max: 8 } }).closed).toBe("server-too-old");
    const viewer = join();
    owner.close();
    expect(viewer.closed).toBe("owner-gone");
    expect(join().closed).toBe("owner-gone");
  });
});
