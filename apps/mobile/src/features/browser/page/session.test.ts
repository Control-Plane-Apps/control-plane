import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  BROWSER_STREAM_CLOSE,
  sensitive,
  type BrowserStreamCloseReason,
} from "@cp/shared/browserStream";
import {
  SAMPLE_TAB_ID,
  SAMPLE_TARGETS,
  SAMPLE_THREAD_ID,
  startFakeStream,
  type FakeSocket,
} from "@cp/shared/testing/browserStream";

import {
  BrowserSession,
  NotAllowed,
  SignInNeeded,
  shortName,
  type SessionHost,
} from "./session.ts";

/** Lets promises settle: the session itself has no timers. */
const settle = async () => {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
};

async function startPhone() {
  const fake = startFakeStream();
  const told: string[] = [];
  const renewals: boolean[] = [];
  const written: Array<{ bytes: Uint8Array; last: boolean }> = [];
  const waiting: Array<{ ms: number; run: () => void }> = [];
  let now = 0;
  let end: FakeSocket | null = null;
  let addressError: Error | null = null;
  let hangs: "address" | "socket" | null = null;
  let writeError: Error | null = null;
  const cancelled = vi.fn();
  const host: SessionHost = {
    address: async (renew) => {
      renewals.push(renew);
      if (addressError) throw addressError;
      if (hangs === "address") return new Promise(() => {});
      return "ws://pretend.test/";
    },
    connect: () => {
      if (hangs === "socket") {
        return {
          send: () => {},
          close: () => {},
          onOpen: () => {},
          onMessage: () => {},
          onClose: () => {},
        };
      }
      const near = fake.server.connectViewer();
      end = near;
      const socket = {
        send: near.send,
        close: near.close,
        onOpen: () => {},
        onMessage: (_data: string | Uint8Array) => {},
        onClose: (_code: number) => {},
      };
      near.onMessage = (data) => socket.onMessage(data);
      near.onClose = (code) => socket.onClose(code);
      queueMicrotask(() => socket.onOpen());
      return socket;
    },
    draw: async () => {},
    changed: () => {},
    focused: () => {},
    tell: (text) => told.push(text),
    openDownload: () => ({
      write: async (bytes, last) => {
        if (writeError) throw writeError;
        written.push({ bytes, last });
      },
      cancel: cancelled,
    }),
    now: () => now,
    later: (ms, run) => {
      const entry = { ms, run };
      waiting.push(entry);
      return () => {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
      };
    },
    random: () => 0.5,
  };
  const session = new BrowserSession(
    {
      threadId: SAMPLE_THREAD_ID,
      label: "iPhone",
      device: "iPhone",
      machine: "Sample desktop",
      appVersion: "0.0.0-test",
      platform: "ios",
    },
    host,
  );
  session.start();
  await settle();
  const sent = () =>
    fake.owner.received.flatMap((entry) => (entry.type === "from-viewer" ? [entry.message] : []));
  return {
    ...fake,
    session,
    told,
    renewals,
    written,
    waiting,
    cancelled,
    sent,
    inputs: () => sent().flatMap((message) => (message.type === "input" ? [message.event] : [])),
    pass: (ms: number) => {
      now += ms;
      session.tick();
    },
    closeWith: async (reason: BrowserStreamCloseReason) => {
      end?.close(BROWSER_STREAM_CLOSE[reason].code, reason);
      await settle();
    },
    failAddress: (error: Error | null) => {
      addressError = error;
    },
    hang: (at: "address" | "socket" | null) => {
      hangs = at;
    },
    failWrites: () => {
      writeError = new Error("full");
    },
    /** Runs the one pending reconnect. */
    reconnect: async () => {
      waiting.shift()?.run();
      await settle();
    },
  };
}

const text = (value: string) =>
  ({ kind: "text", text: sensitive(value), replaceBefore: 0 }) as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a phone joining a browser", () => {
  it("shows the first tab, without taking control", async () => {
    const { session, sent } = await startPhone();
    expect(session.phase).toBe("live");
    expect(session.tabId).toBe(SAMPLE_TAB_ID);
    expect(session.hasPicture).toBe(true);
    expect(session.inControl).toBe(false);
    expect(sent().map(({ type }) => type)).toEqual(["watch", "viewport"]);
  });

  it("takes control with a tap and opens the tapped field", async () => {
    const { session, inputs } = await startPhone();
    expect(session.click(SAMPLE_TARGETS.email, "left", 1)).toBe(true);
    expect(session.inControl).toBe(true);
    expect(session.focus?.field).toBe("email");
    expect(session.choseField).toBe(true);
    expect(inputs().map((event) => ("phase" in event ? event.phase : event.kind))).toEqual([
      "move",
      "down",
      "up",
    ]);
  });

  it("does not raise the keyboard for a field the agent chose", async () => {
    const { session, owner } = await startPhone();
    owner.send({ type: "focus", tabId: SAMPLE_TAB_ID, field: "text", area: null });
    expect(session.focus?.field).toBe("text");
    expect(session.choseField).toBe(false);
  });
});

describe("control", () => {
  it("never types while someone else is in control, but a tap takes over", async () => {
    const { session, join, inputs } = await startPhone();
    join({ label: "Sample laptop" }).send({ type: "take-control", tabId: SAMPLE_TAB_ID });
    expect(session.otherController).toBe("Sample laptop");
    expect(session.type(text("x"))).toBe(false);
    expect(session.scroll({ x: 1, y: 1 }, 0, 10)).toBe(false);
    expect(inputs()).toEqual([]);
    expect(session.click({ x: 400, y: 300 }, "left", 1)).toBe(true);
    expect(session.inControl).toBe(true);
  });

  it("needs the button while a password is being typed", async () => {
    const { session, owner, join, inputs, told } = await startPhone();
    join({ label: "Sample laptop" }).send({ type: "take-control", tabId: SAMPLE_TAB_ID });
    owner.setControl({ takeover: "button", hold: "password", holdEndsInMs: 120_000 });
    expect(session.click({ x: 400, y: 300 }, "left", 1)).toBe(false);
    session.navigate({ kind: "reload", ignoreCache: false });
    expect(inputs()).toEqual([]);
    expect(told).toHaveLength(2);
    expect(session.inControl).toBe(false);
    session.takeControl();
    expect(session.inControl).toBe(true);
  });

  it("counts down the agent's wait and can end it", async () => {
    const { session, owner, pass } = await startPhone();
    session.click({ x: 400, y: 300 }, "left", 1);
    // Using the page also holds it when there is no agent.
    expect(session.control).toMatchObject({ agent: "idle", hold: "person" });
    expect(session.agentWaits).toBeNull();
    owner.setControl({ agent: "waiting" });
    expect(session.agentWaits).toBe(10);
    pass(3_500);
    expect(session.agentWaits).toBe(7);
    session.letAgentContinue();
    expect(session.agentWaits).toBeNull();
  });
});

describe("tabs", () => {
  it("follows a pop-up of the page in use and returns when it closes", async () => {
    const { session, owner } = await startPhone();
    session.takeControl();
    const [first] = owner.tabs;
    const popUp = { ...first!, tabId: "tab-pop", openerTabId: SAMPLE_TAB_ID };
    owner.send({ type: "tabs", tabs: [first!, popUp], profiles: [] });
    expect(session.tabId).toBe("tab-pop");
    owner.send({ type: "tabs", tabs: [first!], profiles: [] });
    expect(session.tabId).toBe(SAMPLE_TAB_ID);
  });

  it("does not follow the agent's pop-ups", async () => {
    const { session, owner } = await startPhone();
    const [first] = owner.tabs;
    const popUp = { ...first!, tabId: "tab-pop", openerTabId: SAMPLE_TAB_ID };
    owner.send({ type: "tabs", tabs: [first!, popUp], profiles: [] });
    expect(session.tabId).toBe(SAMPLE_TAB_ID);
  });

  it("shows a tab opened here", async () => {
    const { session, owner } = await startPhone();
    session.openTab("https://boats.example.test/tides");
    expect(owner.tabs).toHaveLength(2);
    expect(session.tab?.url).toBe("https://boats.example.test/tides");
  });

  it("keeps the page's size unless this phone asks to fit it", async () => {
    const { session, sent } = await startPhone();
    const spaces = () =>
      sent().flatMap((message) =>
        message.type === "viewport" ? [[message.mode, message.width]] : [],
      );
    session.setSpace(402, 700, 3);
    expect(spaces()).toEqual([["keep", 390]]);
    session.setFitToPhone(true);
    session.setSpace(700, 402, 3);
    expect(spaces().slice(1)).toEqual([
      ["follow", 402],
      ["follow", 700],
    ]);
  });
});

describe("a lost connection", () => {
  it("throws away typing instead of keeping it for later", async () => {
    const { session, closeWith, reconnect, inputs } = await startPhone();
    await closeWith("owner-gone");
    expect(session.type(text("made-up"))).toBe(false);
    expect(session.click({ x: 1, y: 1 }, "left", 1)).toBe(false);
    await reconnect();
    expect(session.phase).toBe("live");
    expect(session.hasPicture).toBe(true);
    expect(inputs()).toEqual([]);
  });

  it("waits longer after each failure", async () => {
    const { waiting, failAddress, closeWith, reconnect } = await startPhone();
    failAddress(new Error("offline"));
    await closeWith("owner-gone");
    const pauses: number[] = [];
    for (let time = 0; time < 9; time += 1) {
      pauses.push(waiting[0]!.ms);
      await reconnect();
    }
    expect(pauses).toEqual([500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000]);
  });

  it("notices a silent connection", async () => {
    const { session, pass, waiting } = await startPhone();
    pass(20_001);
    expect(session.phase).toBe("connecting");
    expect(waiting).toHaveLength(1);
  });

  it.each(["address", "socket"] as const)(
    "gives up on an attempt whose %s never answers, says so and tries again",
    async (at) => {
      const { session, hang, pass, waiting, reconnect } = await startPhone();
      hang(at);
      session.retry();
      await settle();
      pass(20_000);
      expect(session).toMatchObject({ phase: "connecting", notice: null });
      pass(1_000);
      expect(session.notice).toMatchObject({
        title: "Can't reach the browser on Sample desktop",
        retry: true,
      });
      expect(waiting).toHaveLength(1);
      // Waiting for the next attempt is not an attempt.
      pass(60_000);
      expect(waiting).toHaveLength(1);
      hang(null);
      await reconnect();
      expect(session).toMatchObject({ phase: "live", notice: null });
    },
  );

  it("renews an expired sign-in once, not in a loop", async () => {
    const { session, renewals, closeWith } = await startPhone();
    await closeWith("expired");
    expect(renewals).toEqual([false, true]);
    expect(session.phase).toBe("live");
    await closeWith("expired");
    expect(session.phase).toBe("stopped");
    expect(session.notice?.title).toContain("signed out");
    expect(renewals).toHaveLength(2);
  });

  it("says when the phone is signed out", async () => {
    const { session, failAddress, waiting } = await startPhone();
    failAddress(new SignInNeeded());
    session.retry();
    await settle();
    expect(session.phase).toBe("stopped");
    expect(waiting).toEqual([]);
  });

  it("stops asking once the machine refuses this phone, and can be told to try again", async () => {
    const { session, failAddress, renewals, waiting } = await startPhone();
    failAddress(new NotAllowed());
    session.retry();
    await settle();
    expect(session).toMatchObject({ phase: "stopped", tabs: [] });
    expect(session.notice).toMatchObject({
      title: "This iPhone may not use this browser",
      retry: true,
    });
    expect(waiting).toEqual([]);
    expect(renewals).toHaveLength(2);
    failAddress(null);
    session.retry();
    await settle();
    expect(session.phase).toBe("live");
  });

  it.each([
    ["revoked", "This iPhone was removed from Sample desktop"],
    ["not-allowed", "This iPhone may not use this browser"],
    ["thread-gone", "This thread is gone"],
    ["too-many-viewers", "Too many devices are watching"],
    ["client-too-old", "Update Control Plane"],
    ["server-too-old", "Update Control Plane on Sample desktop"],
  ] as const)("stops for good after %s", async (reason, title) => {
    const { session, closeWith, waiting } = await startPhone();
    await closeWith(reason);
    expect(session.phase).toBe("stopped");
    expect(session.notice?.title).toBe(title);
    expect(session.hasPicture).toBe(false);
    // Also no address, title or open question.
    expect(session).toMatchObject({ tabs: [], tabId: null, tab: null, prompt: null });
    expect(waiting).toEqual([]);
  });

  it("shows the browser again when trying again is allowed", async () => {
    const { session, closeWith } = await startPhone();
    await closeWith("not-allowed");
    session.retry();
    await settle();
    expect(session).toMatchObject({ phase: "live", tabId: SAMPLE_TAB_ID, hasPicture: true });
  });

  it("lets go of everything in the background and gets a new picture afterwards", async () => {
    const { session, owner, renewals, waiting } = await startPhone();
    session.takeControl();
    owner.ask({ kind: "dialog", style: "alert", message: "Hi", defaultText: sensitive("") });
    session.pause();
    expect(session).toMatchObject({ phase: "paused", hasPicture: false, prompt: null });
    expect(owner.received.at(-1)?.type).toBe("viewer-left");
    expect(waiting).toEqual([]);
    session.start();
    await settle();
    expect(session.hasPicture).toBe(true);
    expect(renewals).toHaveLength(2);
  });
});

describe("picture quality", () => {
  it("is low on cellular", async () => {
    const { session, sent } = await startPhone();
    session.setCellular(true);
    session.setCellular(false);
    expect(sent().flatMap((message) => (message.type === "quality" ? [message.mode] : []))).toEqual(
      ["low", "normal"],
    );
  });
});

describe("prompts and files", () => {
  it("answers a site sign-in without the words showing up in any text form", async () => {
    const { session, owner, sent } = await startPhone();
    const id = owner.ask({ kind: "site-login", realm: "Harbour", proxy: false });
    session.answer(id, {
      kind: "site-login",
      user: sensitive("made-up-user"),
      password: sensitive("made-up-word"),
    });
    const answer = owner.answers.get(id);
    expect(answer?.kind === "site-login" && answer.password.reveal()).toBe("made-up-word");
    expect(session.prompt).toBeNull();
    expect(JSON.stringify(sent())).not.toContain("made-up");
  });

  it("uploads chosen files, then answers with them", async () => {
    const { session, owner } = await startPhone();
    const id = owner.ask({ kind: "files", multiple: true, accept: [] });
    const big = new Uint8Array(1_500_000).map((_, index) => index % 251);
    session.upload(id, [new File([big], "chart.png"), new File([], "empty.txt")]);
    await vi.waitFor(() => expect(owner.answers.has(id)).toBe(true));
    const answer = owner.answers.get(id);
    const files = answer?.kind === "files" ? answer.transferIds : [];
    expect(files).toHaveLength(2);
    expect(owner.uploads.get(files[0]!)?.reveal()).toEqual(big);
    expect(owner.uploads.get(files[1]!)?.reveal()).toHaveLength(0);
    expect(session.uploading).toBeNull();
  });

  it("refuses a file that is too large before sending any of it", async () => {
    const { session, owner, sent, told } = await startPhone();
    const id = owner.ask({ kind: "files", multiple: false, accept: [] });
    session.upload(id, [{ name: "a", type: "", size: 100 * 1024 * 1024 + 1 } as File]);
    expect(told).toEqual(["A file can be up to 100 MB."]);
    expect(sent().some(({ type }) => type === "upload-start")).toBe(false);
  });

  it("writes a download in order and only after it was accepted", async () => {
    const { session, owner, written } = await startPhone();
    const bytes = new Uint8Array(1_500_000).map((_, index) => index % 251);
    const id = owner.offerDownload("tides.pdf", bytes);
    await settle();
    expect(written).toEqual([]);
    session.acceptDownload(id);
    await vi.waitFor(() => expect(written.at(-1)?.last).toBe(true));
    expect(Buffer.concat(written.map((piece) => piece.bytes)).equals(bytes)).toBe(true);
    await vi.waitFor(() => expect(session.downloads).toEqual([]));
  });

  it("cancels a download that cannot be written", async () => {
    const { session, owner, failWrites, cancelled, told, sent } = await startPhone();
    failWrites();
    session.acceptDownload(owner.offerDownload("tides.pdf", new Uint8Array(10)));
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1));
    expect(told).toEqual(["The download did not finish."]);
    expect(sent().at(-1)?.type).toBe("transfer-cancel");
    expect(session.downloads).toEqual([]);
  });

  it("says that a running download was interrupted, and nothing about an offer", async () => {
    const { session, owner, closeWith, reconnect, cancelled, told } = await startPhone();
    const offer = () =>
      owner.send({
        type: "download",
        transferId: "file-1",
        tabId: SAMPLE_TAB_ID,
        name: sensitive("tides.pdf"),
        mime: "",
        size: 10,
      });
    offer();
    await closeWith("silent");
    expect(told).toEqual([]);
    await reconnect();
    offer();
    session.acceptDownload("file-1");
    await closeWith("silent");
    expect(told).toEqual(["The download did not finish."]);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(session.downloads).toEqual([]);
  });

  it("tells the machine about Not now", async () => {
    const { session, owner, sent } = await startPhone();
    const transferId = owner.offerDownload("tides.pdf", new Uint8Array(10));
    session.dismissDownload(transferId);
    expect(session.downloads).toEqual([]);
    expect(sent().at(-1)).toEqual({ type: "transfer-cancel", transferId, reason: "person" });
  });

  it("copies the selection", async () => {
    const { session } = await startPhone();
    await expect(session.copy(false).then((value) => value.reveal())).resolves.toBe(
      "made-up selection",
    );
  });
});

it("shortens long file names and keeps the ending", () => {
  expect(shortName("")).toBe("file");
  expect(shortName(`${"a".repeat(300)}.pdf`)).toMatch(/^a{251}\.pdf$/);
});
