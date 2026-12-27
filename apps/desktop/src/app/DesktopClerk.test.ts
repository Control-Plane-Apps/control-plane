import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { createClerkBridgeMock, storageAdapter, storageMock } = vi.hoisted(() => ({
  createClerkBridgeMock: vi.fn(),
  storageAdapter: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
  storageMock: vi.fn(),
}));

vi.mock("@clerk/electron", () => ({
  createClerkBridge: createClerkBridgeMock,
}));

vi.mock("@clerk/electron/storage", () => ({
  storage: storageMock,
}));

const { requestSingleInstanceLockMock } = vi.hoisted(() => ({
  requestSingleInstanceLockMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { requestSingleInstanceLock: requestSingleInstanceLockMock },
}));

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HomeMigrationRecord } from "@cp/shared/home";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const encodeHomeMigrationRecord = Schema.encodeSync(Schema.fromJsonString(HomeMigrationRecord));

const makeDesktopClerkLayer = (isDevelopment = true, events: string[] = []) => {
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir: "/tmp/cp-state",
    isDevelopment,
    appDataDirectory: "/tmp/app-data",
    path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopClerk.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
      ),
    ),
  );
};

describe("DesktopClerk", () => {
  beforeEach(() => {
    createClerkBridgeMock.mockReset();
    storageMock.mockReset();
  });

  it.effect("acquires and releases the SDK bridge with the layer", () => {
    const cleanup = vi.fn();
    const events: string[] = [];
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockImplementation(() => {
      events.push("createClerkBridge");
      return { cleanup, isPrimaryInstance: true };
    });

    return Effect.gen(function* () {
      yield* Effect.scoped(Layer.build(makeDesktopClerkLayer(true, events)));

      assert.deepEqual(createClerkBridgeMock.mock.calls, [
        [
          {
            storage: storageAdapter,
            passkeys: true,
            renderer: { scheme: "t3code-dev", host: "app" },
          },
        ],
      ]);
      assert.equal(cleanup.mock.calls.length, 1);
      // The bridge acquires Electron's single-instance lock at creation, and
      // the lock both lives in and creates the userData directory — so the
      // real path must be set before the bridge exists.
      assert.deepEqual(events, ["setPath:userData:/tmp/app-data/t3code-dev", "createClerkBridge"]);
      storageMock.mockClear();
      createClerkBridgeMock.mockClear();
    });
  });

  // The bridge registers its scheme as privileged, which Electron rejects once
  // `ready` has fired. Any awaited read on the way to the bridge hands the main
  // thread back to Electron, which can emit `ready` first.
  it.effect("creates the bridge from the real environment without awaiting I/O", () => {
    const events: string[] = [];
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockImplementation(() => {
      events.push("createClerkBridge");
      return { cleanup: vi.fn(), isPrimaryInstance: true };
    });

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // A moved home and profile make the resolvers read the most: symlink
      // checks, the move record, and both profile directories.
      const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "cp-clerk-home-" });
      const appDataDirectory = `${homeDirectory}/Library/Application Support`;
      yield* fs.makeDirectory(`${homeDirectory}/.cplane/userdata`, { recursive: true });
      yield* fs.makeDirectory(`${appDataDirectory}/cplane`, { recursive: true });
      yield* fs.writeFileString(
        `${homeDirectory}/.cplane/userdata/home-migration.json`,
        encodeHomeMigrationRecord({ state: "complete", from: `${homeDirectory}/.t3` }),
      );

      const electronApp = {
        setPath: (name: string, value: string) =>
          Effect.sync(() => {
            events.push(`setPath:${name}:${value}`);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const layer = DesktopClerk.layer.pipe(
        Layer.provideMerge(
          DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop/dist-electron",
            homeDirectory,
            platform: "darwin",
            processArch: "arm64",
            appVersion: "0.0.22",
            appPath: "/Applications/Control Plane.app/Contents/Resources/app.asar",
            isPackaged: true,
            resourcesPath: "/Applications/Control Plane.app/Contents/Resources",
            runningUnderArm64Translation: false,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({}),
            Layer.succeed(ElectronApp.ElectronApp, electronApp),
          ),
        ),
      );

      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- runSync fails if anything on the way to the bridge suspends on I/O; it.effect would mask that.
      const environment = Effect.runSync(
        Effect.scoped(
          Layer.build(layer).pipe(
            Effect.map((context) => Context.get(context, DesktopEnvironment.DesktopEnvironment)),
          ),
        ),
      );

      assert.equal(environment.stateDir, `${homeDirectory}/.cplane/userdata`);
      assert.deepEqual(events, [
        `setPath:userData:${appDataDirectory}/cplane`,
        "createClerkBridge",
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);
  });

  it.effect("preserves bridge initialization failures", () => {
    const cause = new Error("bridge initialization failed");
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockImplementationOnce(() => {
      throw cause;
    });

    return Effect.gen(function* () {
      const error = yield* Effect.scoped(Layer.build(makeDesktopClerkLayer())).pipe(Effect.flip);

      assert.instanceOf(error, DesktopClerk.DesktopClerkBridgeInitializationError);
      assert.equal(error.stateDir, "/tmp/cp-state");
      assert.equal(error.isDevelopment, true);
      assert.strictEqual(error.cause, cause);
      assert.equal(
        error.message,
        'Failed to initialize the desktop Clerk bridge for state directory "/tmp/cp-state" (development: true).',
      );
    });
  });

  it.effect("preserves bridge cleanup failures", () => {
    const cause = new Error("bridge cleanup failed");
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockReturnValue({
      cleanup: () => {
        throw cause;
      },
    });

    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(makeDesktopClerkLayer(false))));

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, DesktopClerk.DesktopClerkBridgeCleanupError);
        assert.equal(error.stateDir, "/tmp/cp-state");
        assert.equal(error.isDevelopment, false);
        assert.strictEqual(error.cause, cause);
        assert.equal(
          error.message,
          'Failed to clean up the desktop Clerk bridge for state directory "/tmp/cp-state" (development: false).',
        );
      }
    });
  });

  it.effect("registers the second-instance handler in the primary instance", () => {
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: true });
    const quit = vi.fn();
    const registeredEvents: string[] = [];
    const electronApp = {
      quit: Effect.sync(quit),
      on: (eventName: string) =>
        Effect.sync(() => {
          registeredEvents.push(eventName);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {} as ElectronWindow.ElectronWindow["Service"];

    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      const exit = yield* Effect.exit(Effect.scoped(clerk.configure));

      assert.isTrue(Exit.isSuccess(exit));
      assert.equal(quit.mock.calls.length, 0);
      assert.deepEqual(registeredEvents, ["second-instance"]);
    }).pipe(
      Effect.provide(makeDesktopClerkLayer()),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
    );
  });

  it.effect("quits and interrupts startup in a secondary instance", () => {
    storageMock.mockReturnValue(storageAdapter);
    createClerkBridgeMock.mockReturnValue({ cleanup: vi.fn(), isPrimaryInstance: false });
    const quit = vi.fn();
    const registeredEvents: string[] = [];
    const electronApp = {
      quit: Effect.sync(quit),
      on: (eventName: string) =>
        Effect.sync(() => {
          registeredEvents.push(eventName);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {} as ElectronWindow.ElectronWindow["Service"];

    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      const exit = yield* Effect.exit(Effect.scoped(clerk.configure));

      assert.isTrue(Exit.hasInterrupts(exit));
      assert.equal(quit.mock.calls.length, 1);
      assert.deepEqual(registeredEvents, []);
    }).pipe(
      Effect.provide(makeDesktopClerkLayer()),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
    );
  });
});

// Control Plane ships with T3 Connect off, so main.ts provides this layer.
describe("DesktopClerk without T3 Connect", () => {
  const makeLayerWithoutBridge = (platform: NodeJS.Platform, events: string[] = []) => {
    const environment = DesktopEnvironment.DesktopEnvironment.of({
      stateDir: "/tmp/cp-state",
      isDevelopment: true,
      platform,
      appDataDirectory: "/tmp/app-data",
      path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);
    const electronApp = {
      setPath: (name: string, value: string) =>
        Effect.sync(() => {
          events.push(`setPath:${name}:${value}`);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    return DesktopClerk.layerWithoutBridge.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
          Layer.succeed(ElectronApp.ElectronApp, electronApp),
        ),
      ),
    );
  };

  const configureWith = (layer: Layer.Layer<DesktopClerk.DesktopClerk>) => {
    const quit = vi.fn();
    const registeredEvents: string[] = [];
    const electronApp = {
      quit: Effect.sync(quit),
      on: (eventName: string) =>
        Effect.sync(() => {
          registeredEvents.push(eventName);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      const exit = yield* Effect.exit(Effect.scoped(clerk.configure));
      return { exit, quitCalls: quit.mock.calls.length, registeredEvents };
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
    );
  };

  beforeEach(() => {
    createClerkBridgeMock.mockReset();
    requestSingleInstanceLockMock.mockReset();
  });

  it.effect("takes the single-instance lock itself, synchronously, with no Clerk bridge", () => {
    const events: string[] = [];
    requestSingleInstanceLockMock.mockImplementation(() => {
      events.push("requestSingleInstanceLock");
      return true;
    });

    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- runSync fails if anything before app ready suspends; it.effect would mask that.
    Effect.runSync(Effect.scoped(Layer.build(makeLayerWithoutBridge("linux", events))));

    // The lock lives in userData, so the real path must be set first.
    assert.deepEqual(events, [
      "setPath:userData:/tmp/app-data/t3code-dev",
      "requestSingleInstanceLock",
    ]);
    assert.equal(createClerkBridgeMock.mock.calls.length, 0);
    return Effect.gen(function* () {
      const { exit, quitCalls, registeredEvents } = yield* configureWith(
        makeLayerWithoutBridge("linux"),
      );
      assert.isTrue(Exit.isSuccess(exit));
      assert.equal(quitCalls, 0);
      assert.deepEqual(registeredEvents, ["second-instance"]);
    });
  });

  it.effect("quits a second instance before app ready", () => {
    requestSingleInstanceLockMock.mockReturnValue(false);

    return Effect.gen(function* () {
      const { exit, quitCalls, registeredEvents } = yield* configureWith(
        makeLayerWithoutBridge("win32"),
      );
      assert.isTrue(Exit.hasInterrupts(exit));
      assert.equal(quitCalls, 1);
      assert.deepEqual(registeredEvents, []);
    });
  });

  it.effect("leaves relaunches to macOS without taking the lock", () =>
    Effect.gen(function* () {
      const { exit } = yield* configureWith(makeLayerWithoutBridge("darwin"));
      assert.isTrue(Exit.isSuccess(exit));
      assert.equal(requestSingleInstanceLockMock.mock.calls.length, 0);
    }),
  );
});
