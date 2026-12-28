import * as NodeVM from "node:vm";
import { it as effectIt } from "@effect/vitest";
import { HostProcessPlatform } from "@cp/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as BrowserSession from "./BrowserSession.ts";
import { FOCUSED_FIELD_EXPRESSION } from "./HumanHold.ts";
import * as PreviewManager from "./Manager.ts";

const { fromId } = vi.hoisted(() => ({
  fromId: vi.fn<(_id?: number) => unknown>(() => null),
}));

vi.mock("electron", () => ({
  BrowserWindow: Object.assign(vi.fn(), { fromWebContents: () => null }),
  ClipboardItem: vi.fn(),
  clipboard: {},
  nativeImage: {},
  shell: {},
  session: {},
  webContents: { fromId, getFocusedWebContents: () => null },
}));

const layer = PreviewManager.layer.pipe(
  Layer.provideMerge(
    Layer.succeed(
      BrowserSession.BrowserSession,
      BrowserSession.BrowserSession.of({
        getPartition: () => Effect.succeed("persist:t3code-preview-test"),
        isPartition: () => true,
        getSession: () => Effect.die("unexpected getSession"),
        clearCookies: () => Effect.void,
        clearCache: () => Effect.void,
        releaseEphemeralSessions: () => Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of({
        browserArtifactsDir: "/tmp/cp/dev/browser-artifacts",
        dirname: "/tmp/cp/desktop",
        path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
  ),
  Layer.provideMerge(FileSystem.layerNoop({})),
  Layer.provideMerge(Path.layer),
  Layer.provideMerge(Layer.succeed(HostProcessPlatform, "darwin")),
);

const field = (overrides: object = {}) => ({
  nested: false,
  secret: false,
  inputCount: 0,
  ...overrides,
});

const makeGuest = () => {
  const listeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
  const listen = (event: string, listener: (...args: ReadonlyArray<unknown>) => void) => {
    listeners.set(event, listener);
  };
  const guest = {
    focused: field() as unknown,
    nestedFields: [] as Array<unknown>,
    sendCommand: vi.fn(
      async (method: string, _params?: Record<string, unknown>): Promise<unknown> =>
        method === "Runtime.evaluate"
          ? { result: { value: { width: 800, height: 600 } } }
          : undefined,
    ),
    insertText: vi.fn(async (_text: string) => undefined),
    fire: (event: string, ...args: ReadonlyArray<unknown>) => listeners.get(event)?.({}, ...args),
    windowOptions: (): unknown => undefined,
    openPopup: (window: unknown) => listeners.get("did-create-window")?.(window),
    human: (signal: unknown = { kind: "pointer", x: 5, y: 5, button: 0 }) =>
      listeners.get("preview:human-input")?.({}, signal),
  };
  fromId.mockReturnValue({
    id: 42,
    get mainFrame() {
      return {
        executeJavaScript: async () => guest.focused,
        framesInSubtree: [
          {},
          ...guest.nestedFields.map((report) => ({ executeJavaScript: async () => report })),
        ],
      };
    },
    isDestroyed: () => false,
    getType: () => "webview",
    getURL: () => "https://example.com",
    getTitle: () => "Example",
    isLoading: () => false,
    isDevToolsOpened: () => false,
    getZoomFactor: () => 1.5,
    setZoomFactor: vi.fn(),
    setAudioMuted: vi.fn(),
    isCurrentlyAudible: () => false,
    on: listen,
    off: vi.fn(),
    ipc: { on: listen, off: vi.fn() },
    send: vi.fn(),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: (handler: (details: object) => unknown) => {
      guest.windowOptions = () =>
        handler({ disposition: "new-window", url: "https://example.com/sign-in" });
    },
    insertCSS: async () => "css",
    removeInsertedCSS: async () => undefined,
    insertText: guest.insertText,
    session: { on: vi.fn() },
    listeners: () => [],
    getBackgroundThrottling: () => true,
    setBackgroundThrottling: vi.fn(),
    invalidate: vi.fn(),
    debugger: {
      isAttached: () => false,
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: guest.sendCommand,
      on: (_event: string, listener: (...args: ReadonlyArray<unknown>) => void) =>
        listen(`debugger:${_event}`, listener),
      off: vi.fn(),
    },
  });
  return guest;
};

const withTab = <A, E>(
  use: (
    manager: PreviewManager.PreviewManager["Service"],
    guest: ReturnType<typeof makeGuest>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const manager = yield* PreviewManager.PreviewManager;
    const guest = makeGuest();
    yield* manager.createTab("tab_1");
    yield* manager.registerWebview("tab_1", 42);
    // Attach the debugger now, so later calls are the action's own.
    yield* manager.automationEvaluate("tab_1", { expression: "1" });
    guest.sendCommand.mockClear();
    return yield* use(manager, guest);
  }).pipe(Effect.provide(layer), Effect.scoped);

const evaluate = (manager: PreviewManager.PreviewManager["Service"]) =>
  manager
    .automationEvaluate("tab_1", { expression: "document.title" })
    .pipe(Effect.asVoid, Effect.flip);

beforeEach(() => {
  fromId.mockReset();
});

describe("waiting for the person using the browser", () => {
  effectIt.effect("keeps the page of a person when an agent goes to another one", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.human();
        yield* TestClock.adjust(1);
        const before = manager.sharedTabState("tab_1")?.navStatus;
        const error = yield* Effect.flip(
          manager.navigate("tab_1", "https://next.example.com/", true),
        );
        expect(error).toMatchObject({ _tag: "PreviewAutomationHumanControlError" });
        expect(manager.sharedTabState("tab_1")?.navStatus).toEqual(before);
        // The person's own address bar never waits.
        yield* Effect.ignore(manager.navigate("tab_1", "https://next.example.com/"));
        expect(manager.sharedTabState("tab_1")?.navStatus).toMatchObject({
          url: "https://next.example.com/",
        });
      }),
    ),
  );

  effectIt.effect(
    "tells people elsewhere about the hold, and of an agent only while it waits",
    () =>
      withTab((manager, guest) =>
        Effect.gen(function* () {
          expect(manager.sharedTabState("made-up")).toBeNull();
          expect(manager.sharedTabState("tab_1")).toMatchObject({ agent: "idle", hold: null });
          const sharedTabs = yield* manager.sharedTabs;
          const notices: string[] = [];
          sharedTabs.subscribe(({ type }) => notices.push(type));
          guest.human();
          yield* TestClock.adjust(4_000);
          expect(manager.sharedTabState("tab_1")).toMatchObject({
            agent: "idle",
            hold: { reason: "person", endsInMs: 6_000 },
          });
          const turn = yield* manager
            .awaitAgentTurn("tab_1", "click", 60_000)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(1);
          expect(manager.sharedTabState("tab_1")?.agent).toBe("waiting");
          yield* TestClock.adjust(7_000);
          yield* Fiber.join(turn);
          expect(manager.sharedTabState("tab_1")).toMatchObject({ agent: "idle", hold: null });
          expect(notices.filter((type) => type === "agent")).toHaveLength(2);

          guest.human();
          yield* TestClock.adjust(1);
          const stopped = yield* manager
            .awaitAgentTurn("tab_1", "click", 60_000)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust(1);
          yield* Fiber.interrupt(stopped);
          expect(manager.sharedTabState("tab_1")?.agent).toBe("idle");
        }),
      ),
  );

  effectIt.effect("holds an action until 10 seconds after the last input", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.human();
        yield* TestClock.adjust(6_000);
        guest.human({ kind: "key", key: "a", code: "KeyA" });
        const turn = yield* manager
          .awaitAgentTurn("tab_1", "click", 60_000)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(9_500);
        expect(turn.pollUnsafe()).toBeUndefined();

        const error = yield* evaluate(manager);
        expect(error.message).toContain("nothing was done");
        expect(guest.sendCommand).not.toHaveBeenCalled();

        yield* TestClock.adjust(1_000);
        yield* Fiber.join(turn);
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
      }),
    ),
  );

  effectIt.effect("fails a waiting action when its own time runs out", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.human();
        const turn = yield* manager
          .awaitAgentTurn("tab_1", "click", 3_000)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(3_000);
        expect(yield* Fiber.join(turn)).toMatchObject({
          _tag: "PreviewAutomationHumanControlError",
          reason: "input",
        });
      }),
    ),
  );

  effectIt.effect("never waits when nobody has used the tab", () =>
    withTab((manager) => manager.awaitAgentTurn("tab_1", "click", 0)),
  );

  effectIt.effect("holds everything for two minutes while a password field has focus", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.focused = field({ secret: true });
        guest.human();
        yield* TestClock.adjust(60_000);
        for (const attempt of [
          evaluate(manager),
          manager.automationSnapshot("tab_1").pipe(Effect.asVoid, Effect.flip),
          manager.automationWaitFor("tab_1", { text: "Welcome" }).pipe(Effect.flip),
        ]) {
          expect(yield* attempt).toMatchObject({ reason: "secret" });
        }
        expect(guest.sendCommand).not.toHaveBeenCalled();
        yield* TestClock.adjust(60_000);
        yield* manager.awaitAgentTurn("tab_1", "evaluate", 0);
      }),
    ),
  );

  effectIt.effect("finds a code field inside a nested frame and notices typing there", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.focused = field({ nested: true });
        guest.nestedFields = [null, field({ secret: true, inputCount: 1 })];
        guest.human();
        yield* TestClock.adjust(100_000);
        expect(yield* evaluate(manager)).toMatchObject({ reason: "secret" });
        guest.nestedFields = [null, field({ secret: true, inputCount: 2 })];
        yield* TestClock.adjust(100_000);
        expect(yield* evaluate(manager)).toMatchObject({ reason: "secret" });
      }),
    ),
  );

  effectIt.effect("treats a page that does not answer as a password field", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.focused = undefined;
        guest.human();
        yield* TestClock.adjust(30_000);
        expect(yield* evaluate(manager)).toMatchObject({ reason: "secret" });
      }),
    ),
  );

  effectIt.effect("a new page ends the password wait but not the ten seconds", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.focused = field({ secret: true });
        guest.human();
        yield* TestClock.adjust(5_000);
        guest.fire("did-navigate");
        expect(yield* evaluate(manager)).toMatchObject({ reason: "input" });
        yield* TestClock.adjust(5_000);
        yield* manager.awaitAgentTurn("tab_1", "evaluate", 0);
      }),
    ),
  );

  effectIt.effect("letting the agent continue ends the wait until the next input", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const holds: Array<string | undefined> = [];
        yield* manager.subscribeStateChanges((_tabId, state) =>
          Effect.sync(() => {
            if (holds.at(-1) !== state.agentHold || holds.length === 0) holds.push(state.agentHold);
          }),
        );
        guest.focused = field({ secret: true });
        guest.human();
        yield* TestClock.adjust(1_000);
        yield* manager.letAgentContinue("tab_1");
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
        guest.human();
        yield* TestClock.adjust(1_000);
        expect(yield* evaluate(manager)).toMatchObject({ reason: "secret" });
        expect(holds.filter((hold) => hold !== undefined)).toContain("secret");
        expect(holds).toContain(undefined);
      }),
    ),
  );

  effectIt.effect("counts scrolling, popups and clicks inside frames", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const popup = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
        guest.openPopup({
          once: vi.fn(),
          isDestroyed: () => false,
          isVisible: () => true,
          webContents: {
            setIgnoreMenuShortcuts: vi.fn(),
            setWindowOpenHandler: vi.fn(),
            on: (event: string, listener: () => void) => popup.set(event, listener),
          },
        });
        for (const act of [
          () => guest.fire("input-event", { type: "mouseWheel" }),
          () => guest.fire("before-mouse-event", { type: "mouseDown", x: 400, y: 300 }),
          () => popup.get("before-mouse-event")?.({}, { type: "mouseDown" }),
          () => popup.get("before-input-event")?.({}, { type: "keyDown", key: "a" }),
        ]) {
          act();
          expect(yield* evaluate(manager)).toMatchObject({ reason: "input" });
          yield* manager.letAgentContinue("tab_1");
        }
        guest.fire("input-event", { type: "mouseMove" });
        guest.fire("before-mouse-event", { type: "mouseMove", x: 400, y: 300 });
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
      }),
    ),
  );

  effectIt.effect("does not mistake the agent's own click for a person", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.sendCommand.mockImplementation(async (method, params) => {
          if (method === "Runtime.evaluate")
            return { result: { value: { width: 800, height: 600 } } };
          if (params?.["type"] === "mousePressed") {
            // The tab is zoomed to 150 percent, so view pixels differ.
            guest.fire("before-mouse-event", { type: "mouseDown", x: 180, y: 120 });
            guest.human({ kind: "pointer", x: 120, y: 80, button: 0 });
          }
          return undefined;
        });
        const click = yield* manager
          .automationClick("tab_1", { x: 120, y: 80 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(200);
        yield* Fiber.join(click);
        yield* manager.awaitAgentTurn("tab_1", "click", 0);
      }),
    ),
  );

  effectIt.effect("releases the mouse when a person acts between press and release", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.sendCommand.mockImplementation(async (method, params) => {
          if (method === "Runtime.evaluate")
            return { result: { value: { width: 800, height: 600 } } };
          if (params?.["type"] === "mousePressed")
            guest.human({ kind: "pointer", x: 400, y: 300, button: 0 });
          return undefined;
        });
        const click = yield* manager
          .automationClick("tab_1", { x: 120, y: 80 })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(200);
        expect((yield* Fiber.join(click)).message).toContain("Part of this may have happened");
        expect(
          guest.sendCommand.mock.calls.flatMap(([method, params]) =>
            method === "Input.dispatchMouseEvent" ? [params?.["type"]] : [],
          ),
        ).toEqual(["mousePressed", "mouseReleased"]);
      }),
    ),
  );

  effectIt.effect("says nothing was done when a person acts before the press", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const click = yield* manager
          .automationClick("tab_1", { x: 120, y: 80 })
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust(100);
        guest.human();
        yield* TestClock.adjust(100);
        expect((yield* Fiber.join(click)).message).toContain("nothing was done");
        expect(guest.sendCommand).not.toHaveBeenCalledWith(
          "Input.dispatchMouseEvent",
          expect.anything(),
        );
      }),
    ),
  );

  effectIt.effect("keeps what the page logs during password entry from agents", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        guest.sendCommand.mockImplementation(async (method) =>
          method === "Runtime.evaluate" ? { result: { value: {} } } : undefined,
        );
        fromId.mockReturnValue(
          Object.assign(fromId() as object, {
            setBackgroundThrottling: vi.fn(),
            capturePage: async () => ({
              getSize: () => ({ width: 10, height: 10 }),
              toPNG: () => Buffer.from("png"),
            }),
          }),
        );
        const log = (value: string) =>
          guest.fire("debugger:message", "Runtime.consoleAPICalled", { args: [{ value }] });
        log("before");
        guest.focused = field({ secret: true });
        guest.human();
        yield* TestClock.adjust(1_000);
        log("typed-marker");
        yield* manager.letAgentContinue("tab_1");
        log("after");
        const snapshot = yield* manager.automationSnapshot("tab_1");
        expect(snapshot.consoleEntries.map((entry) => entry.text)).toEqual(["before", "after"]);
      }),
    ),
  );
});

describe("FOCUSED_FIELD_EXPRESSION", () => {
  const secret = (attributes: Record<string, string | number>, tagName = "INPUT") =>
    NodeVM.runInNewContext(FOCUSED_FIELD_EXPRESSION, {
      performance: { eventCounts: new Map([["keydown", 2]]) },
      document: {
        activeElement: {
          tagName,
          type: "text",
          maxLength: -1,
          name: "",
          id: "",
          ...attributes,
          getAttribute: (name: string) => attributes[name] ?? null,
        },
      },
    }).secret;

  it.each([
    { type: "password" },
    { autocomplete: "section-a one-time-code" },
    { name: "otp" },
    { id: "verificationCode" },
    { id: "user_pin" },
    { placeholder: "Security code" },
    { name: "smsCode" },
    { maxLength: 1 },
  ])("recognizes %o", (attributes) => {
    expect(secret(attributes)).toBe(true);
  });

  it.each([
    { name: "q", type: "search" },
    { name: "email" },
    { id: "shipping-address" },
    { name: "zipcode" },
    { placeholder: "Find options" },
  ])("leaves %o alone", (attributes) => {
    expect(secret(attributes)).toBe(false);
  });
});

describe("someone using the browser from elsewhere", () => {
  const typed = { kind: "text", text: "made up", replaceBefore: 0 } as const;

  effectIt.effect("makes the agent wait for them, like for a person at this machine", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const shared = yield* manager.sharedTabs;
        yield* Effect.promise(() => shared.watch("tab_1", { mode: "normal", onEvent: () => {} }));
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
        yield* Effect.promise(() => shared.input("tab_1", typed));
        expect(guest.insertText).toHaveBeenCalledExactlyOnceWith("made up");
        expect(yield* evaluate(manager)).toMatchObject({ reason: "input" });
        yield* TestClock.adjust(10_500);
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
      }),
    ),
  );

  effectIt.effect("cannot type into a tab nobody shares", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const shared = yield* manager.sharedTabs;
        yield* Effect.promise(() => shared.input("tab_1", typed));
        expect(guest.insertText).not.toHaveBeenCalled();
        yield* manager.automationEvaluate("tab_1", { expression: "document.title" });
      }),
    ),
  );

  effectIt.effect("opens their sign-in windows out of sight, and local ones as before", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const shared = yield* manager.sharedTabs;
        const local = guest.windowOptions();
        expect(local).toMatchObject({ action: "allow" });
        expect(local).not.toMatchObject({ overrideBrowserWindowOptions: { show: false } });
        yield* Effect.promise(() => shared.watch("tab_1", { mode: "normal", onEvent: () => {} }));
        expect(guest.windowOptions()).toMatchObject({
          action: "allow",
          overrideBrowserWindowOptions: { show: false },
        });
        guest.human();
        yield* Effect.yieldNow;
        expect(guest.windowOptions()).toEqual(local);
      }),
    ),
  );

  effectIt.effect("opens at most five windows nobody at this machine sees", () =>
    withTab((manager, guest) =>
      Effect.gen(function* () {
        const shared = yield* manager.sharedTabs;
        yield* Effect.promise(() => shared.watch("tab_1", { mode: "normal", onEvent: () => {} }));
        const closers: Array<() => void> = [];
        const open = () => {
          const options = guest.windowOptions();
          if ((options as { action: string }).action === "deny") return "deny";
          guest.openPopup({
            once: (_event: string, listener: () => void) => closers.push(listener),
            isDestroyed: () => false,
            isVisible: () => false,
            show: vi.fn(),
            destroy: vi.fn(),
            webContents: {
              setIgnoreMenuShortcuts: vi.fn(),
              setWindowOpenHandler: vi.fn(),
              on: vi.fn(),
              isDestroyed: () => false,
              getURL: () => "https://example.com/",
              getTitle: () => "Made up",
              isLoading: () => false,
              navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            },
          });
          return "allow";
        };
        const all = Array.from({ length: 7 }, open);
        expect(all.filter((action) => action === "allow")).toHaveLength(5);
        closers[0]?.();
        expect(open()).toBe("allow");
        expect(open()).toBe("deny");
        // Someone at this machine sees the windows, and may open more.
        guest.human();
        yield* Effect.yieldNow;
        expect(open()).toBe("allow");
      }),
    ),
  );

  effectIt.effect("tells the app window which tabs to keep rendering", () =>
    withTab((manager) =>
      Effect.gen(function* () {
        const shared = yield* manager.sharedTabs;
        const seen: Array<ReadonlyArray<string>> = [];
        yield* manager.subscribeHostedTabs((tabs) =>
          Effect.sync(() => void seen.push(tabs.map((tab) => tab.tabId))),
        );
        yield* Effect.promise(() => shared.watch("tab_1", { mode: "low", onEvent: () => {} }));
        yield* Effect.promise(() => shared.unwatch("tab_1"));
        yield* Effect.yieldNow;
        expect(seen).toEqual([["tab_1"], []]);
      }),
    ),
  );
});
