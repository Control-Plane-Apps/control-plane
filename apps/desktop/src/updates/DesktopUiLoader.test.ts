import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import { openSignedUi } from "./DesktopUiSignature.ts";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { UI_ACTIVATE, UI_CHECK, UI_HEALTH, UI_PROBE } from "../ipc/channels.ts";
import { openUiLoader, type VerifiedUi } from "./DesktopUiLoader.ts";
import { createUiWindows } from "./DesktopUiWindow.ts";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-ui-"));
  roots.push(root);
  const bundles = new Map<string, VerifiedUi>();
  const open = () =>
    openUiLoader(root, async (revision) => {
      const ui = bundles.get(revision);
      if (!ui) throw Error("incompatible");
      return ui;
    });
  async function stage(sequence: number) {
    const revision = "build" + sequence;
    const directory = await NodeFSP.mkdtemp(NodePath.join(root, "ui"));
    const files = new Map<string, string>();
    for (const [name, text] of [
      ["index.html", `<script src="/__ui/${revision}/chunk.js"></script>`],
      ["chunk.js", revision],
    ] as const) {
      files.set(name, NodeCrypto.createHash("sha256").update(text).digest("hex"));
      await NodeFSP.writeFile(NodePath.join(directory, name), text);
    }
    const ui = { directory, revision, sequence, files };
    bundles.set(revision, ui);
    await NodeFSP.writeFile(NodePath.join(root, "candidate.json"), JSON.stringify({ revision }));
    return ui;
  }
  return { open, stage, bundles };
}

function createWindow(windows: ReturnType<typeof createUiWindows>) {
  const mainFrame = {};
  const event = { senderFrame: mainFrame };
  const ipc = Object.assign(new NodeEvents.EventEmitter(), { handle: vi.fn() });
  const home = "t3code://app/";
  let url = home;
  const navigations = new NodeEvents.EventEmitter();
  const send = vi.fn((channel: string, nonce: string) => {
    if (channel === UI_PROBE)
      ipc.emit(UI_HEALTH, event, new URL(url).searchParams.get("__uiTicket"), "responsive", nonce);
  });
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    ipc,
    send,
    mainFrame,
    getURL: () => url,
    isDestroyed: () => false,
    loadURL: async (location: string) => {
      url = location;
      navigations.emit("loaded");
    },
  });
  windows.attach(contents as unknown as WebContents, home)();
  const invoke = (key: string, ...args: unknown[]) =>
    ipc.handle.mock.calls.find(([channel]) => channel === key)![1](event, ...args);
  return {
    send,
    url: () => new URL(url),
    setRoute: (hash: string) => {
      url = new URL(hash, url).href;
    },
    nextLoad: () => new Promise<void>((resolve) => navigations.once("loaded", resolve)),
    check: () => invoke(UI_CHECK),
    activate: (revision: string) => invoke(UI_ACTIVATE, revision),
    receipt: (phase: string, source = new URL(url), nonce?: string) =>
      ipc.emit(UI_HEALTH, event, source.searchParams.get("__uiTicket"), phase, nonce),
    close: () => contents.emit("destroyed"),
  };
}

describe("signed UI selection", () => {
  it("pins windows independently, verifies served bytes and requires both receipts", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    const windows = createUiWindows(loader);
    const a = createWindow(windows);
    const b = createWindow(windows);
    const ui = await stage(1);
    expect(a.activate(ui.revision)).toBe(false);
    expect(await a.check()).toBe(ui.revision);
    expect(a.activate(ui.revision)).toBe(true);
    expect((await windows.serve(a.url()))?.bytes?.toString()).toContain("build1");
    expect(await windows.serve(b.url())).toBeNull();
    a.receipt("rendered");
    expect((await open()).current()).toBeNull();
    a.receipt("connected");
    await loader.drain();
    expect(loader.current()).toBe(ui);
    expect((await open()).current()).toBe(ui);
    expect(await b.check()).toBe(ui.revision);
    const next = await stage(2);
    expect(await b.check()).toBe(next.revision);
    expect(b.activate(next.revision)).toBe(true);
    expect((await windows.serve(a.url()))?.bytes?.toString()).toContain("build1");
    expect((await windows.serve(b.url()))?.bytes?.toString()).toContain("build2");
    await NodeFSP.writeFile(NodePath.join(ui.directory, "chunk.js"), "changed");
    expect((await windows.serve(new URL("t3code://app/__ui/build1/chunk.js")))?.bytes).toBeNull();
    a.close();
    b.close();
  });
  it("quarantines an unrenderable trial, reopens bundled UI and expires other windows' offers", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    vi.useFakeTimers();
    const windows = createUiWindows(loader);
    const window = createWindow(windows);
    const other = createWindow(windows);
    await stage(1);
    const stale = await other.check();
    window.activate(await window.check());
    window.receipt("connected");
    const reopened = window.nextLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    await reopened;
    expect(window.url().searchParams.has("__uiTicket")).toBe(true);
    expect(await windows.serve(window.url())).toBeNull();
    expect(other.activate(stale)).toBe(false);
    expect(await (await open()).candidate()).toBeNull();
    window.close();
    other.close();
  });
  it("waits through an outage then rolls back a failed post-auth mount to the verified UI", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    vi.useFakeTimers();
    const previous = await stage(1);
    loader.pin(previous);
    await loader.healthy(previous);
    const windows = createUiWindows(loader);
    const window = createWindow(windows);
    window.receipt("rendered");
    window.receipt("connected");
    await stage(2);
    expect(window.activate(await window.check())).toBe(true);
    const trial = window.url();
    window.receipt("auth-wait");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(window.send).toHaveBeenCalledTimes(3);
    expect(window.url()).toEqual(trial);
    expect((await loader.candidate())?.revision).toBe("build2");
    window.receipt("auth-settled");
    window.receipt("connected");
    expect(loader.current()).toBe(previous);
    const reopened = window.nextLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    await reopened;
    expect(window.url().searchParams.get("__uiTicket")).not.toBe(
      trial.searchParams.get("__uiTicket"),
    );
    expect((await windows.serve(window.url()))?.bytes?.toString()).toContain("build1");
    expect(await (await open()).candidate()).toBeNull();
    window.close();
  });
  it("bounds responsive auth waits without quarantining a candidate or looping on fallback", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    vi.useFakeTimers();
    const previous = await stage(1);
    loader.pin(previous);
    await loader.healthy(previous);
    const windows = createUiWindows(loader);
    const window = createWindow(windows);
    window.receipt("rendered");
    window.receipt("connected");
    const candidate = await stage(2);
    window.setRoute("#/thread/keep-checkpoint");
    expect(window.activate(await window.check())).toBe(true);
    const trial = window.url();
    window.receipt("auth-wait");
    await vi.advanceTimersByTimeAsync(149_999);
    expect(window.send).toHaveBeenCalledTimes(4);
    expect(window.url().href).toBe(trial.href);
    await vi.advanceTimersByTimeAsync(1);
    const fallback = window.url();
    expect(fallback.hash).toBe("#/thread/keep-checkpoint");
    expect(fallback.searchParams.get("__uiTicket")).not.toBe(trial.searchParams.get("__uiTicket"));
    expect((await windows.serve(fallback))?.bytes?.toString()).toContain("build1");
    window.receipt("auth-wait");
    window.receipt("responsive", trial, window.send.mock.calls.at(-1)?.[1]);
    window.receipt("auth-settled", trial);
    window.receipt("rendered", trial);
    window.receipt("connected", trial);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(window.url().href).toBe(fallback.href);
    expect(await window.check()).toBeNull();
    await loader.drain();
    const restarted = await open();
    expect(restarted.current()).toBe(previous);
    expect(await restarted.candidate()).toBe(candidate);
    window.close();
  });
  it("rolls back a frozen auth wait even after duplicate wait and invalid probe receipts", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    vi.useFakeTimers();
    const windows = createUiWindows(loader);
    const window = createWindow(windows);
    await stage(1);
    window.activate(await window.check());
    window.send.mockImplementation(() => {});
    window.receipt("auth-wait");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(window.send).toHaveBeenCalledOnce();
    window.receipt("auth-wait");
    window.receipt("responsive");
    const reopened = window.nextLoad();
    await vi.advanceTimersByTimeAsync(10_000);
    await reopened;
    expect(await windows.serve(window.url())).toBeNull();
    expect(await (await open()).candidate()).toBeNull();
    window.close();
  });
  it("does not promote offline renders or quarantine them on timeout", async () => {
    const { open, stage } = await fixture();
    const loader = await open();
    vi.useFakeTimers();
    const window = createWindow(createUiWindows(loader));
    await stage(1);
    window.activate(await window.check());
    window.receipt("rendered");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(loader.current()).toBeNull();
    expect((await loader.candidate())?.revision).toBe("build1");
    window.close();
  });
  it("rolls back offline, rejects a stale replay and ignores incompatible cached copies", async () => {
    const { open, stage, bundles } = await fixture();
    const loader = await open();
    const first = await stage(1);
    loader.pin(first);
    await loader.healthy(first);
    const second = await stage(2);
    loader.pin(second);
    await loader.healthy(second);
    await loader.quarantine(second);
    const restored = await open();
    expect(restored.current()).toBe(first);
    expect(await restored.candidate()).toBeNull();
    bundles.clear();
    expect((await open()).current()).toBeNull();
  });
});

it("accepts only intact compatible bundles signed by the shell's pinned key", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "signed-ui-"));
  roots.push(root);
  const revision = "b".repeat(40);
  const bundle = NodePath.join(root, "revisions", revision);
  const client = NodePath.join(bundle, "client");
  await NodeFSP.mkdir(client, { recursive: true });
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pin = publicKey.export({ type: "spki", format: "pem" }).toString();
  const index = `<script src="/__ui/${revision}/chunk.js"></script>`;
  const version = "0.0.126";
  const files = [];
  for (const [path, text] of [
    ["index.html", index],
    ["chunk.js", "boot()"],
  ] as const) {
    await NodeFSP.writeFile(NodePath.join(client, path), text);
    files.push({
      path,
      size: Buffer.byteLength(text),
      sha256: NodeCrypto.createHash("sha256").update(text).digest("hex"),
    });
  }
  const manifest = JSON.stringify({
    channel: "stable",
    revision,
    sequence: 1,
    compatibility: [{ shell: version, server: version, bridge: 1 }],
    files,
  });
  await NodeFSP.writeFile(NodePath.join(bundle, "manifest.json"), manifest);
  await NodeFSP.writeFile(NodePath.join(root, "candidate.json"), JSON.stringify({ revision }));
  const loader = await openSignedUi({ root, version }, pin);
  expect(await loader?.candidate()).toBeNull();
  await NodeFSP.writeFile(
    NodePath.join(bundle, "manifest.sig"),
    NodeCrypto.sign(null, Buffer.from(manifest), privateKey).toString("base64"),
  );
  expect((await loader?.candidate())?.revision).toBe(revision);
  expect(await (await openSignedUi({ root, version: "0.0.127" }, pin))?.candidate()).toBeNull();
  await NodeFSP.writeFile(NodePath.join(bundle, "manifest.json"), manifest + " ");
  expect(await loader?.candidate()).toBeNull();
  await NodeFSP.writeFile(NodePath.join(bundle, "manifest.json"), manifest);
  await NodeFSP.writeFile(NodePath.join(client, "chunk.js"), "evil()");
  expect(await loader?.candidate()).toBeNull();
  await NodeFSP.rm(NodePath.join(client, "chunk.js"));
  expect(await loader?.candidate()).toBeNull();
});
