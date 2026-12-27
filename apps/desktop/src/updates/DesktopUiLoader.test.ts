import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { openSignedUi } from "./DesktopUiSignature.ts";
import type { WebContents } from "electron";
import { afterEach, describe, expect, vi } from "vite-plus/test";
import { UI_ACTIVATE, UI_CHECK, UI_HEALTH, UI_PROBE, UI_STAGED } from "../ipc/channels.ts";
import { openUiLoader, type VerifiedUi } from "./DesktopUiLoader.ts";
import { createUiWindows } from "./DesktopUiWindow.ts";

afterEach(() => {
  vi.useRealTimers();
});

const withFiles = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const awaitP = <A>(value: A | Promise<A>) => Effect.promise(() => Promise.resolve(value));
const write = Effect.fn(function* (file: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, text);
});

const fixture = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-ui-" });
  const bundles = new Map<string, VerifiedUi>();
  const open = () =>
    openUiLoader(root, async (revision) => {
      const ui = bundles.get(revision);
      if (!ui) throw Error("incompatible");
      return ui;
    });
  const stage = Effect.fn(function* (sequence: number) {
    const revision = "build" + sequence;
    const directory = yield* fs.makeTempDirectory({ directory: root, prefix: "ui" });
    const files = new Map<string, string>();
    for (const [name, text] of [
      ["index.html", `<script src="/__ui/${revision}/chunk.js"></script>`],
      ["chunk.js", revision],
    ] as const) {
      files.set(name, NodeCrypto.createHash("sha256").update(text).digest("hex"));
      yield* write(path.join(directory, name), text);
    }
    const ui = { directory, revision, sequence, files };
    bundles.set(revision, ui);
    yield* write(path.join(root, "candidate.json"), toJson({ revision }));
    return ui;
  });
  return { open, stage, bundles, path };
});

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
  const reload = windows.attach(contents as unknown as WebContents, home);
  reload();
  const invoke = (key: string, ...args: unknown[]) =>
    ipc.handle.mock.calls.find(([channel]) => channel === key)![1](event, ...args);
  return {
    send,
    crash() {
      contents.emit("did-navigate-in-page", {}, url, true);
      url = "";
      contents.emit("render-process-gone", {}, { reason: "crashed" });
      reload();
    },
    url: () => new URL(url),
    setRoute: (hash: string) => {
      url = new URL(hash, url).href;
    },
    nextLoad: () => new Promise<void>((resolve) => navigations.once("loaded", resolve)),
    check: () => invoke(UI_CHECK),
    activate: (revision: string | { recover: string }) => invoke(UI_ACTIVATE, revision),
    receipt: (phase: string, source = new URL(url), nonce?: string) =>
      ipc.emit(UI_HEALTH, event, source.searchParams.get("__uiTicket"), phase, nonce),
    close: () => contents.emit("destroyed"),
  };
}

describe("signed UI selection", () => {
  it.effect("recovers the selected thread after a promoted renderer crashes", () =>
    withFiles(
      Effect.gen(function* () {
        const { open, stage } = yield* fixture();
        const loader = yield* open();
        const windows = createUiWindows(loader);
        const window = createWindow(windows);
        for (const sequence of [1, 2]) {
          yield* stage(sequence);
          expect(window.activate(yield* awaitP(window.check()))).toBe(true);
          window.receipt("rendered");
          window.receipt("connected");
          yield* awaitP(loader.drain());
        }
        window.setRoute("#/env/thread");
        window.crash();
        expect(window.url().hash).toBe("#/env/thread");
        expect((yield* awaitP(windows.serve(window.url())))?.bytes?.toString()).toContain("build1");
        yield* awaitP(loader.drain());
        expect((yield* open()).current()?.revision).toBe("build1");
        window.close();
      }),
    ),
  );
  it.effect("notifies live windows without activating or trusting the staged pointer", () =>
    withFiles(
      Effect.gen(function* () {
        const { open, stage } = yield* fixture();
        const loader = yield* open();
        const windows = createUiWindows(loader);
        const closed = createWindow(windows);
        const live = createWindow(windows);
        closed.close();
        const ui = yield* stage(1);
        windows.staged();
        expect(live.send).toHaveBeenCalledWith(UI_STAGED);
        expect(closed.send).not.toHaveBeenCalled();
        expect(live.activate(ui.revision)).toBe(false);
        expect(yield* awaitP(live.check())).toBe(ui.revision);
        expect(loader.current()).toBeNull();
        const quarantine = loader.quarantine(ui);
        expect(live.activate(ui.revision)).toBe(false);
        yield* awaitP(quarantine);
        expect(yield* awaitP(live.check())).toBeNull();
        live.close();
      }),
    ),
  );
  it.effect("pins windows independently, verifies served bytes and requires both receipts", () =>
    withFiles(
      Effect.gen(function* () {
        const { open, stage, path } = yield* fixture();
        const loader = yield* open();
        const windows = createUiWindows(loader);
        const a = createWindow(windows);
        const b = createWindow(windows);
        const ui = yield* stage(1);
        expect(a.activate(ui.revision)).toBe(false);
        expect(yield* awaitP(a.check())).toBe(ui.revision);
        expect(a.activate(ui.revision)).toBe(true);
        expect((yield* awaitP(windows.serve(a.url())))?.bytes?.toString()).toContain("build1");
        expect(yield* awaitP(windows.serve(b.url()))).toBeNull();
        a.receipt("rendered");
        expect((yield* open()).current()).toBeNull();
        a.receipt("connected");
        yield* awaitP(loader.drain());
        expect(loader.current()).toBe(ui);
        expect((yield* open()).current()).toBe(ui);
        expect(yield* awaitP(b.check())).toBe(ui.revision);
        const next = yield* stage(2);
        expect(yield* awaitP(b.check())).toBe(next.revision);
        expect(b.activate(next.revision)).toBe(true);
        expect((yield* awaitP(windows.serve(a.url())))?.bytes?.toString()).toContain("build1");
        expect((yield* awaitP(windows.serve(b.url())))?.bytes?.toString()).toContain("build2");
        yield* write(path.join(ui.directory, "chunk.js"), "changed");
        expect(
          (yield* awaitP(windows.serve(new URL("t3code://app/__ui/build1/chunk.js"))))?.bytes,
        ).toBeNull();
        a.close();
        b.close();
      }),
    ),
  );
  it.effect(
    "quarantines an unrenderable trial, reopens bundled UI and expires other windows' offers",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const windows = createUiWindows(loader);
          const window = createWindow(windows);
          const other = createWindow(windows);
          yield* stage(1);
          const stale = yield* awaitP(other.check());
          window.activate(yield* awaitP(window.check()));
          window.receipt("connected");
          const reopened = window.nextLoad();
          yield* awaitP(vi.advanceTimersByTimeAsync(30_000));
          yield* awaitP(reopened);
          expect(window.url().searchParams.has("__uiTicket")).toBe(true);
          expect(yield* awaitP(windows.serve(window.url()))).toBeNull();
          expect(other.activate(stale)).toBe(false);
          expect(yield* awaitP((yield* open()).candidate())).toBeNull();
          window.close();
          other.close();
        }),
      ),
  );
  it.effect(
    "waits through an outage then rolls back a failed post-auth mount to the verified UI",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const previous = yield* stage(1);
          loader.pin(previous);
          yield* awaitP(loader.healthy(previous));
          const windows = createUiWindows(loader);
          const window = createWindow(windows);
          window.receipt("rendered");
          window.receipt("connected");
          yield* stage(2);
          expect(window.activate(yield* awaitP(window.check()))).toBe(true);
          const trial = window.url();
          window.receipt("auth-wait");
          yield* awaitP(vi.advanceTimersByTimeAsync(90_000));
          expect(window.send).toHaveBeenCalledTimes(3);
          expect(window.url()).toEqual(trial);
          expect((yield* awaitP(loader.candidate()))?.revision).toBe("build2");
          window.receipt("auth-settled");
          window.receipt("connected");
          expect(loader.current()).toBe(previous);
          const reopened = window.nextLoad();
          yield* awaitP(vi.advanceTimersByTimeAsync(30_000));
          yield* awaitP(reopened);
          expect(window.url().searchParams.get("__uiTicket")).not.toBe(
            trial.searchParams.get("__uiTicket"),
          );
          expect((yield* awaitP(windows.serve(window.url())))?.bytes?.toString()).toContain(
            "build1",
          );
          expect(yield* awaitP((yield* open()).candidate())).toBeNull();
          window.close();
        }),
      ),
  );
  it.effect(
    "bounds responsive auth waits without quarantining a candidate or looping on fallback",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const previous = yield* stage(1);
          loader.pin(previous);
          yield* awaitP(loader.healthy(previous));
          const windows = createUiWindows(loader);
          const window = createWindow(windows);
          window.receipt("rendered");
          window.receipt("connected");
          const candidate = yield* stage(2);
          window.setRoute("#/thread/keep-checkpoint");
          expect(window.activate(yield* awaitP(window.check()))).toBe(true);
          const trial = window.url();
          window.receipt("auth-wait");
          yield* awaitP(vi.advanceTimersByTimeAsync(149_999));
          expect(window.send).toHaveBeenCalledTimes(4);
          expect(window.url().href).toBe(trial.href);
          yield* awaitP(vi.advanceTimersByTimeAsync(1));
          const fallback = window.url();
          expect(fallback.hash).toBe("#/thread/keep-checkpoint");
          expect(fallback.searchParams.get("__uiTicket")).not.toBe(
            trial.searchParams.get("__uiTicket"),
          );
          expect((yield* awaitP(windows.serve(fallback)))?.bytes?.toString()).toContain("build1");
          window.receipt("auth-wait");
          window.receipt("responsive", trial, window.send.mock.calls.at(-1)?.[1]);
          window.receipt("auth-settled", trial);
          window.receipt("rendered", trial);
          window.receipt("connected", trial);
          yield* awaitP(vi.advanceTimersByTimeAsync(300_000));
          expect(window.url().href).toBe(fallback.href);
          expect(yield* awaitP(window.check())).toBeNull();
          yield* awaitP(loader.drain());
          const restarted = yield* open();
          expect(restarted.current()).toBe(previous);
          expect(yield* awaitP(restarted.candidate())).toBe(candidate);
          window.close();
        }),
      ),
  );
  it.effect(
    "rolls back a frozen auth wait even after duplicate wait and invalid probe receipts",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const windows = createUiWindows(loader);
          const window = createWindow(windows);
          yield* stage(1);
          window.activate(yield* awaitP(window.check()));
          window.send.mockImplementation(() => {});
          window.receipt("auth-wait");
          yield* awaitP(vi.advanceTimersByTimeAsync(30_000));
          expect(window.send).toHaveBeenCalledOnce();
          window.receipt("auth-wait");
          window.receipt("responsive");
          const reopened = window.nextLoad();
          yield* awaitP(vi.advanceTimersByTimeAsync(10_000));
          yield* awaitP(reopened);
          expect(yield* awaitP(windows.serve(window.url()))).toBeNull();
          expect(yield* awaitP((yield* open()).candidate())).toBeNull();
          window.close();
        }),
      ),
  );
  it.effect(
    "expires a rendered trial without quarantining it and recovers on the latest route",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const previous = yield* stage(1);
          loader.pin(previous);
          yield* awaitP(loader.healthy(previous));
          const windows = createUiWindows(loader);
          const window = createWindow(windows);
          window.receipt("rendered");
          window.receipt("connected");
          const candidate = yield* stage(2);
          window.setRoute("#/env/first");
          expect(window.activate(yield* awaitP(window.check()))).toBe(true);
          const trial = window.url();
          window.receipt("rendered");
          window.setRoute("#/env/second");
          yield* awaitP(vi.advanceTimersByTimeAsync(149_999));
          expect(yield* awaitP(window.check())).toBeNull();
          yield* awaitP(vi.advanceTimersByTimeAsync(1));
          const recovery = yield* awaitP(window.check());
          expect(recovery).toEqual({ recover: trial.searchParams.get("__uiTicket") });
          // Authentication can finish while drafts still block the recovery checkpoint.
          window.receipt("connected");
          yield* awaitP(loader.drain());
          expect((yield* open()).current()).toBe(previous);
          yield* awaitP(vi.advanceTimersByTimeAsync(45_000));
          expect(window.send).toHaveBeenCalledWith(UI_PROBE, expect.any(String));
          expect(yield* awaitP(window.check())).toEqual(recovery);
          expect(window.activate({ recover: "stale" })).toBe(false);
          expect(window.activate(recovery)).toBe(true);
          expect(window.url().hash).toBe("#/env/second");
          expect((yield* awaitP(windows.serve(window.url())))?.bytes?.toString()).toContain(
            "build1",
          );
          expect(window.activate(recovery)).toBe(false);
          window.receipt("connected", trial);
          window.receipt("rendered");
          const fallback = window.url();
          yield* awaitP(vi.advanceTimersByTimeAsync(300_000));
          expect(window.url()).toEqual(fallback);
          expect((yield* open()).current()).toBe(previous);
          expect(yield* awaitP(window.check())).toBe(candidate.revision);
          yield* stage(3);
          expect(yield* awaitP(window.check())).toBe("build3");
          window.close();
        }),
      ),
  );
  for (const race of ["receipt", "queued promotion"] as const) {
    it.effect("rejects a " + race + " at the deadline before the timeout runs", () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          vi.useFakeTimers();
          const window = createWindow(createUiWindows(loader));
          const candidate = yield* stage(1);
          expect(window.activate(yield* awaitP(window.check()))).toBe(true);
          window.receipt("rendered");
          const ticket = window.url().searchParams.get("__uiTicket");
          yield* awaitP(vi.advanceTimersByTimeAsync(149_999));
          if (race === "queued promotion") window.receipt("connected");
          // Move the monotonic clock ahead before the event loop runs timers or promises.
          const clock = vi.spyOn(performance, "now").mockReturnValue(150_000);
          try {
            if (race === "receipt") window.receipt("connected");
            yield* awaitP(loader.drain());
            expect((yield* open()).current()).toBeNull();
          } finally {
            clock.mockRestore();
          }
          yield* awaitP(vi.advanceTimersByTimeAsync(1));
          expect(yield* awaitP(window.check())).toEqual({ recover: ticket });
          expect((yield* awaitP(loader.candidate()))?.revision).toBe(candidate.revision);
          window.close();
        }),
      ),
    );
  }
  it.effect(
    "recovers a frozen renderer after the verification deadline only when its probe fails",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage } = yield* fixture();
          const loader = yield* open();
          const windows = createUiWindows(loader);
          vi.useFakeTimers();
          const window = createWindow(windows);
          yield* stage(1);
          window.setRoute("#/env/frozen");
          window.activate(yield* awaitP(window.check()));
          window.receipt("rendered");
          window.send.mockImplementation(() => {});
          yield* awaitP(vi.advanceTimersByTimeAsync(180_000));
          expect(window.send).toHaveBeenCalledWith(UI_PROBE, expect.any(String));
          expect((yield* awaitP(loader.candidate()))?.revision).toBe("build1");
          const reopened = window.nextLoad();
          yield* awaitP(vi.advanceTimersByTimeAsync(10_000));
          yield* awaitP(reopened);
          expect(window.url().hash).toBe("#/env/frozen");
          expect(yield* awaitP(windows.serve(window.url()))).toBeNull();
          expect(yield* awaitP(loader.candidate())).toBeNull();
          window.close();
        }),
      ),
  );
  it.effect("does not promote offline renders or quarantine them on timeout", () =>
    withFiles(
      Effect.gen(function* () {
        const { open, stage } = yield* fixture();
        const loader = yield* open();
        vi.useFakeTimers();
        const window = createWindow(createUiWindows(loader));
        yield* stage(1);
        window.activate(yield* awaitP(window.check()));
        window.receipt("rendered");
        yield* awaitP(vi.advanceTimersByTimeAsync(180_000));
        expect(loader.current()).toBeNull();
        expect((yield* awaitP(loader.candidate()))?.revision).toBe("build1");
        window.close();
      }),
    ),
  );
  it.effect(
    "rolls back offline, rejects a stale replay and ignores incompatible cached copies",
    () =>
      withFiles(
        Effect.gen(function* () {
          const { open, stage, bundles } = yield* fixture();
          const loader = yield* open();
          const first = yield* stage(1);
          loader.pin(first);
          yield* awaitP(loader.healthy(first));
          const second = yield* stage(2);
          loader.pin(second);
          yield* awaitP(loader.healthy(second));
          yield* awaitP(loader.quarantine(second));
          const restored = yield* open();
          expect(restored.current()).toBe(first);
          expect(yield* awaitP(restored.candidate())).toBeNull();
          bundles.clear();
          expect((yield* open()).current()).toBeNull();
        }),
      ),
  );
});

it.effect("accepts only intact compatible bundles signed by the shell's pinned key", () =>
  withFiles(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "signed-ui-" });
      const revision = "b".repeat(40);
      const bundle = path.join(root, "revisions", revision);
      const client = path.join(bundle, "client");
      yield* fs.makeDirectory(client, { recursive: true });
      const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
      const pin = publicKey.export({ type: "spki", format: "pem" }).toString();
      const index = `<script src="/__ui/${revision}/chunk.js"></script>`;
      const version = "0.0.126";
      const files = [];
      for (const [name, text] of [
        ["index.html", index],
        ["chunk.js", "boot()"],
      ] as const) {
        yield* write(path.join(client, name), text);
        files.push({
          path: name,
          size: Buffer.byteLength(text),
          sha256: NodeCrypto.createHash("sha256").update(text).digest("hex"),
        });
      }
      const manifest = toJson({
        channel: "stable",
        revision,
        sequence: 1,
        compatibility: [{ shell: version, server: version, bridge: 1 }],
        files,
      });
      yield* write(path.join(bundle, "manifest.json"), manifest);
      yield* write(path.join(root, "candidate.json"), toJson({ revision }));
      const loader = yield* openSignedUi({ root, version }, pin);
      expect(yield* awaitP(loader?.candidate())).toBeNull();
      yield* write(
        path.join(bundle, "manifest.sig"),
        NodeCrypto.sign(null, Buffer.from(manifest), privateKey).toString("base64"),
      );
      expect((yield* awaitP(loader?.candidate()))?.revision).toBe(revision);
      expect(
        yield* awaitP((yield* openSignedUi({ root, version: "0.0.127" }, pin))?.candidate()),
      ).toBeNull();
      let service: string | null = null;
      const dynamic = yield* openSignedUi({ root, version, serverVersion: () => service }, pin);
      if (!dynamic) throw Error("missing dynamic loader");
      expect(yield* awaitP(dynamic.candidate())).toBeNull();
      service = version;
      const verified = yield* awaitP(dynamic.candidate());
      if (!verified) throw Error("missing verified UI");
      dynamic.pin(verified);
      expect(dynamic.eligible(verified)).toBe(true);
      service = "0.0.200";
      expect(dynamic.eligible(verified)).toBe(false);
      yield* awaitP(dynamic.healthy(verified));
      expect(dynamic.current()).toBeNull();
      service = version;
      yield* awaitP(dynamic.healthy(verified));
      expect(dynamic.current()).toBe(verified);
      service = null;
      expect(dynamic.current()).toBeNull();
      yield* fs.remove(path.join(root, "selection.json"));
      expect(yield* openSignedUi({ root, version, serverVersion: null }, pin)).toBeNull();
      const mismatched = yield* openSignedUi({ root, version, serverVersion: "0.0.125" }, pin);
      expect(yield* awaitP(mismatched?.candidate())).toBeNull();
      yield* write(path.join(bundle, "manifest.json"), manifest + " ");
      expect(yield* awaitP(loader?.candidate())).toBeNull();
      yield* write(path.join(bundle, "manifest.json"), manifest);
      yield* write(path.join(client, "chunk.js"), "evil()");
      expect(yield* awaitP(loader?.candidate())).toBeNull();
      yield* fs.remove(path.join(client, "chunk.js"));
      expect(yield* awaitP(loader?.candidate())).toBeNull();
      // Links are rejected even when they point at the signed bytes.
      const outside = path.join(root, "outside");
      yield* write(outside, "boot()");
      yield* fs.symlink(outside, path.join(client, "chunk.js"));
      expect(yield* awaitP(loader?.candidate())).toBeNull();
      yield* fs.remove(path.join(client, "chunk.js"));
      yield* write(path.join(client, "chunk.js"), "boot()");
      expect((yield* awaitP(loader?.candidate()))?.revision).toBe(revision);
      // Only readlink's "not a link" answer (EINVAL) lets an entry count as a
      // plain file or directory. Any other failure refuses the bundle.
      const readLinkFails = (code: string, _tag: "PermissionDenied" | "Unknown") =>
        openSignedUi({ root, version }, pin).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readLink: (target) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag,
                  module: "FileSystem",
                  method: "readLink",
                  pathOrDescriptor: target,
                  cause: Object.assign(new Error(code), { code }),
                }),
              ),
          }),
        );
      expect(
        (yield* awaitP((yield* readLinkFails("EINVAL", "Unknown"))?.candidate()))?.revision,
      ).toBe(revision);
      expect(
        yield* awaitP((yield* readLinkFails("EACCES", "PermissionDenied"))?.candidate()),
      ).toBeNull();
      expect(yield* awaitP((yield* readLinkFails("EIO", "Unknown"))?.candidate())).toBeNull();
      yield* fs.rename(client, outside + "-client");
      yield* fs.symlink(outside + "-client", client);
      expect(yield* awaitP(loader?.candidate())).toBeNull();
    }),
  ),
);
