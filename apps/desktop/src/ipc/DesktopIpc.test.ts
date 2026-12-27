import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "./DesktopIpc.ts";

const invokeMethod: DesktopIpc.DesktopIpcMethod<never, never> = {
  channel: "desktop.test.invoke",
  handler: () => Effect.void,
};

const syncMethod: DesktopIpc.DesktopSyncIpcMethod<never, never> = {
  channel: "desktop.test.sync",
  handler: () => Effect.void,
};

function makeIpcMain(
  overrides: Partial<DesktopIpc.DesktopIpcMain> = {},
): DesktopIpc.DesktopIpcMain {
  return {
    removeHandler: vi.fn(),
    handle: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    ...overrides,
  };
}

function makeRecordingTracer() {
  const recordedSpans: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      recordedSpans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  return { recordedSpans, tracer };
}

describe("DesktopIpc", () => {
  it.effect("preserves invoke registration context and cause", () =>
    Effect.gen(function* () {
      const cause = new Error("invoke registration failed");
      const ipcMain = makeIpcMain({
        handle: () => {
          throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const error = yield* Effect.flip(Effect.scoped(ipc.handle(invokeMethod)));

      assert.instanceOf(error, DesktopIpc.DesktopIpcRegistrationError);
      assert.strictEqual(error.handlerKind, "invoke");
      assert.strictEqual(error.channel, invokeMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.include(error.message, "invoke");
      assert.include(error.message, invokeMethod.channel);
      assert.notInclude(error.message, cause.message);
    }),
  );

  it.effect("forwards the invoke sender to the method", () =>
    Effect.gen(function* () {
      let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_channel, registered) => {
            listener = registered;
          },
        }),
      );
      const sender = { sender: { id: 7 } };
      let received: DesktopIpc.DesktopIpcInvokeEvent | undefined;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle({
            channel: "desktop.test.sender",
            handler: (_raw, event) =>
              Effect.sync(() => {
                received = event;
              }),
          });
          yield* Effect.promise(async () => listener!(sender, undefined));
        }),
      );

      assert.strictEqual(received, sender);
    }),
  );

  it.effect("preserves sync unregistration context and cause in the finalizer defect", () =>
    Effect.gen(function* () {
      const cause = new Error("sync unregistration failed");
      let removeCount = 0;
      const ipcMain = makeIpcMain({
        removeAllListeners: () => {
          removeCount += 1;
          if (removeCount === 2) throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const exit = yield* Effect.exit(Effect.scoped(ipc.handleSync(syncMethod)));

      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Success") return;
      const error = Cause.squash(exit.cause);
      assert.instanceOf(error, DesktopIpc.DesktopIpcUnregistrationError);
      assert.strictEqual(error.handlerKind, "sync");
      assert.strictEqual(error.channel, syncMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }),
  );

  it.effect("keeps sync IPC calls untraced by default and allows opt-in tracing", () =>
    Effect.gen(function* () {
      const { recordedSpans, tracer } = makeRecordingTracer();
      const listeners = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
      const ipc = DesktopIpc.make(
        makeIpcMain({
          on: (channel, listener) => {
            listeners.set(channel, listener);
          },
        }),
      );

      const untracedSync = DesktopIpc.makeSyncIpcMethod({
        channel: "desktop.test.sync.untraced",
        result: Schema.String,
        handler: () => Effect.succeed("ok"),
      });
      const tracedSync = DesktopIpc.makeSyncIpcMethod({
        channel: "desktop.test.sync.traced",
        result: Schema.String,
        trace: true,
        handler: () => Effect.succeed("traced"),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handleSync(untracedSync);
          yield* ipc.handleSync(tracedSync);
          recordedSpans.length = 0;

          for (let i = 0; i < 100; i += 1) {
            const event: DesktopIpc.DesktopIpcSyncEvent = { returnValue: undefined };
            listeners.get(untracedSync.channel)!(event);
            assert.strictEqual(event.returnValue, "ok");
          }
          assert.deepEqual(recordedSpans, []);

          const tracedEvent: DesktopIpc.DesktopIpcSyncEvent = { returnValue: undefined };
          listeners.get(tracedSync.channel)!(tracedEvent);
          assert.strictEqual(tracedEvent.returnValue, "traced");
          assert.deepEqual(recordedSpans, ["desktop.ipc.invokeSync", "desktop.ipc.method"]);
        }),
      ).pipe(Effect.withTracer(tracer));
    }),
  );

  it.effect("allows hot invoke IPC methods to opt out of span recording", () =>
    Effect.gen(function* () {
      const { recordedSpans, tracer } = makeRecordingTracer();
      const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (channel, listener) => {
            handlers.set(channel, listener);
          },
        }),
      );

      const defaultInvoke = DesktopIpc.makeIpcMethod({
        channel: "desktop.test.invoke.default",
        payload: Schema.Void,
        result: Schema.Number,
        handler: () => Effect.succeed(1),
      });
      const untracedInvoke = DesktopIpc.makeIpcMethod({
        channel: "desktop.test.invoke.untraced",
        payload: Schema.Void,
        result: Schema.Number,
        trace: false,
        handler: () => Effect.succeed(2),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle(defaultInvoke);
          yield* ipc.handle(untracedInvoke);
          recordedSpans.length = 0;

          const untracedResult = yield* Effect.promise(async () =>
            handlers.get(untracedInvoke.channel)!({ sender: { id: 1 } }, undefined),
          );
          assert.strictEqual(untracedResult, 2);
          assert.deepEqual(recordedSpans, []);

          const defaultResult = yield* Effect.promise(async () =>
            handlers.get(defaultInvoke.channel)!({ sender: { id: 1 } }, undefined),
          );
          assert.strictEqual(defaultResult, 1);
          assert.deepEqual(recordedSpans, ["desktop.ipc.invoke", "desktop.ipc.method"]);
        }),
      ).pipe(Effect.withTracer(tracer));
    }),
  );
});
