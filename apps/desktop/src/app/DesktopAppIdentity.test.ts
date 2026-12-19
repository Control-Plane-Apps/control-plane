import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const defaultEnvironmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

type TestEnvironmentInput = Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> & {
  readonly env?: Record<string, string | undefined>;
};

interface ElectronAppCalls {
  readonly setAboutPanelOptions: Array<Electron.AboutPanelOptionsOptions>;
  readonly setDockIcon: string[];
  readonly setName: string[];
}

interface RegistrationCalls {
  readonly commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
  readonly writtenFiles: Array<{ readonly path: string; readonly content: string }>;
}

const mockProcess = (exitCode: number) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(99_999_999),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeElectronAppLayer = (calls: ElectronAppCalls) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    whenReady: Effect.void,
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: (name) =>
      Effect.sync(() => {
        calls.setName.push(name);
      }),
    setAboutPanelOptions: (options) =>
      Effect.sync(() => {
        calls.setAboutPanelOptions.push(options);
      }),
    setAppUserModelId: () => Effect.void,
    getLoginItemSettings: Effect.die("unexpected login item read"),
    setLoginItemSettings: () => Effect.die("unexpected login item write"),
    getAppMetrics: Effect.succeed([]),
    isDefaultProtocolClient: () => Effect.succeed(false),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: (iconPath) =>
      Effect.sync(() => {
        calls.setDockIcon.push(iconPath);
      }),
    appendCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);

const makeAssetsLayer = (png: Option.Option<string>) =>
  Layer.succeed(DesktopAssets.DesktopAssets, {
    iconPaths: Effect.succeed({
      ico: Option.none(),
      icns: Option.none(),
      png,
    }),
    resolveResourcePath: () => Effect.succeed(Option.none()),
  } satisfies DesktopAssets.DesktopAssets["Service"]);

const makeEnvironmentLayer = (overrides: TestEnvironmentInput = {}) => {
  const { env, ...environmentOverrides } = overrides;
  return DesktopEnvironment.layer({
    ...defaultEnvironmentInput,
    ...environmentOverrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodePath.layerPosix,
        DesktopConfig.layerTest({
          ...env,
        }),
      ),
    ),
  );
};

const withIdentity = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopAppIdentity.DesktopAppIdentity
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
  >,
  input: {
    readonly calls?: ElectronAppCalls;
    readonly registration?: RegistrationCalls;
    readonly lsregisterExitCode?: number;
    readonly lsregisterMarker?: string | null;
    readonly environment?: TestEnvironmentInput;
    readonly legacyPathExists?: boolean;
    readonly cplanePathExists?: boolean;
    readonly legacyPathProbeError?: PlatformError.PlatformError;
    readonly packageJson?: string;
    readonly pngIconPath?: Option.Option<string>;
  } = {},
) => {
  const calls: ElectronAppCalls = input.calls ?? {
    setAboutPanelOptions: [],
    setDockIcon: [],
    setName: [],
  };
  const registration: RegistrationCalls = input.registration ?? {
    commands: [],
    writtenFiles: [],
  };

  return effect.pipe(
    Effect.provide(
      DesktopAppIdentity.layer.pipe(
        Layer.provideMerge(
          FileSystem.layerNoop({
            exists: (path) =>
              input.legacyPathProbeError
                ? Effect.fail(input.legacyPathProbeError)
                : Effect.succeed(
                    (input.legacyPathExists === true && path.endsWith("/T3 Code (Alpha)")) ||
                      (input.cplanePathExists === true && path.endsWith("/cplane")),
                  ),
            makeDirectory: () => Effect.void,
            readFileString: (path) => {
              if (path.endsWith("/macos-lsregister-bundle")) {
                return input.lsregisterMarker != null
                  ? Effect.succeed(input.lsregisterMarker)
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "readFileString",
                        description: "not found",
                        pathOrDescriptor: path,
                      }),
                    );
              }
              return Effect.succeed(input.packageJson ?? '{"t3codeCommitHash":"abcdef1234567890"}');
            },
            writeFileString: (path, content) =>
              Effect.sync(() => {
                registration.writtenFiles.push({ path, content });
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
              };
              registration.commands.push({
                command: childProcess.command,
                args: childProcess.args,
              });
              return Effect.succeed(mockProcess(input.lsregisterExitCode ?? 0));
            }),
          ),
        ),
        Layer.provideMerge(makeAssetsLayer(input.pngIconPath ?? Option.none())),
        Layer.provideMerge(makeElectronAppLayer(calls)),
        Layer.provideMerge(makeEnvironmentLayer(input.environment)),
      ),
    ),
  );
};

describe("DesktopAppIdentity", () => {
  it.effect("keeps using the legacy userData path when it already exists", () =>
    withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        const userDataPath = yield* identity.resolveUserDataPath;

        assert.equal(userDataPath, "/Users/alice/Library/Application Support/T3 Code (Alpha)");
      }),
      { legacyPathExists: true },
    ),
  );

  it.effect("uses today's userData path when no other profile exists", () =>
    withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        const userDataPath = yield* identity.resolveUserDataPath;

        assert.equal(userDataPath, "/Users/alice/Library/Application Support/t3code");
      }),
    ),
  );

  it.effect("switches to an existing cplane userData path ahead of the legacy one", () =>
    withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        const userDataPath = yield* identity.resolveUserDataPath;

        assert.equal(userDataPath, "/Users/alice/Library/Application Support/cplane");
      }),
      { legacyPathExists: true, cplanePathExists: true },
    ),
  );

  it.effect("preserves failures while inspecting the legacy userData path", () => {
    const legacyPath = "/Users/alice/Library/Application Support/T3 Code (Alpha)";
    const cause = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "exists",
      description: "permission denied",
      pathOrDescriptor: legacyPath,
    });

    return withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        const error = yield* identity.resolveUserDataPath.pipe(Effect.flip);

        assert.instanceOf(error, DesktopAppIdentity.DesktopUserDataPathResolutionError);
        assert.equal(error.legacyPath, legacyPath);
        assert.strictEqual(error.cause, cause);
        assert.equal(
          error.message,
          `Failed to inspect legacy desktop user-data path at "${legacyPath}".`,
        );
      }),
      { legacyPathProbeError: cause },
    );
  });

  it.effect("configures app identity from the environment commit override", () => {
    const calls: ElectronAppCalls = {
      setAboutPanelOptions: [],
      setDockIcon: [],
      setName: [],
    };

    return withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        yield* identity.configure;

        assert.deepEqual(calls.setName, ["Control Plane"]);
        assert.equal(calls.setAboutPanelOptions[0]?.applicationName, "Control Plane");
        assert.equal(calls.setAboutPanelOptions[0]?.applicationVersion, "1.2.3");
        assert.equal(calls.setAboutPanelOptions[0]?.version, "0123456789ab");
        // Packaged: the bundle's own icon stands, so a custom one the user
        // attached survives.
        assert.deepEqual(calls.setDockIcon, []);
      }),
      {
        calls,
        environment: {
          env: {
            T3CODE_COMMIT_HASH: "0123456789abcdef",
          },
        },
        pngIconPath: Option.some("/icon.png"),
      },
    );
  });

  it.effect("sets the dock icon only when running unpackaged", () => {
    const calls: ElectronAppCalls = {
      setAboutPanelOptions: [],
      setDockIcon: [],
      setName: [],
    };

    return withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        yield* identity.configure;

        // Electron shows a generic icon for an unpackaged run, which is the
        // reason this call exists at all.
        assert.deepEqual(calls.setDockIcon, ["/icon.png"]);
      }),
      {
        calls,
        environment: { isPackaged: false },
        pngIconPath: Option.some("/icon.png"),
      },
    );
  });

  it("extracts the macOS .app bundle root from Contents/Resources", () => {
    assert.deepEqual(
      DesktopAppIdentity.resolveMacAppBundlePath(
        "/Applications/Control Plane.app/Contents/Resources",
      ),
      Option.some("/Applications/Control Plane.app"),
    );
    assert.deepEqual(
      DesktopAppIdentity.resolveMacAppBundlePath(
        "/Applications/Control Plane.app/Contents/Resources/",
      ),
      Option.some("/Applications/Control Plane.app"),
    );
    assert.deepEqual(
      DesktopAppIdentity.resolveMacAppBundlePath("/repo/apps/desktop/resources"),
      Option.none(),
    );
    assert.deepEqual(
      DesktopAppIdentity.resolveMacAppBundlePath("/.app/Contents/Resources"),
      Option.none(),
    );
  });

  it.effect(
    "re-registers the packaged macOS app bundle with LaunchServices once per version",
    () => {
      const registration: RegistrationCalls = {
        commands: [],
        writtenFiles: [],
      };

      return withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.refreshMacBundleRegistration;

          assert.deepEqual(registration.commands, [
            {
              command:
                "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
              args: ["-f", "/Applications/Control Plane.app"],
            },
          ]);
          assert.equal(registration.writtenFiles.length, 1);
          assert.equal(
            registration.writtenFiles[0]?.content,
            "0.0.132\n/Applications/Control Plane.app\n",
          );
        }),
        {
          registration,
          lsregisterMarker: "0.0.131\n/Applications/Control Plane.app\n",
          environment: {
            platform: "darwin",
            isPackaged: true,
            appVersion: "0.0.132",
            resourcesPath: "/Applications/Control Plane.app/Contents/Resources",
          },
        },
      );
    },
  );

  it.effect(
    "skips LaunchServices re-registration when version and bundle path are unchanged",
    () => {
      const registration: RegistrationCalls = {
        commands: [],
        writtenFiles: [],
      };

      return withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.refreshMacBundleRegistration;

          assert.deepEqual(registration.commands, []);
          assert.deepEqual(registration.writtenFiles, []);
        }),
        {
          registration,
          lsregisterMarker: "0.0.132\n/Applications/Control Plane.app\n",
          environment: {
            platform: "darwin",
            isPackaged: true,
            appVersion: "0.0.132",
            resourcesPath: "/Applications/Control Plane.app/Contents/Resources",
          },
        },
      );
    },
  );

  it.effect("does not write the marker when lsregister exits non-zero", () => {
    const registration: RegistrationCalls = {
      commands: [],
      writtenFiles: [],
    };

    return withIdentity(
      Effect.gen(function* () {
        const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
        yield* identity.refreshMacBundleRegistration;

        assert.equal(registration.commands.length, 1);
        assert.deepEqual(registration.writtenFiles, []);
      }),
      {
        registration,
        lsregisterExitCode: 1,
        environment: {
          platform: "darwin",
          isPackaged: true,
          appVersion: "0.0.132",
          resourcesPath: "/Applications/Control Plane.app/Contents/Resources",
        },
      },
    );
  });

  for (const [scenario, environment] of [
    ["unpackaged", { platform: "darwin", isPackaged: false }],
    ["non-macOS", { platform: "linux", isPackaged: true }],
    [
      "packaged macOS with a dev server",
      {
        platform: "darwin",
        isPackaged: true,
        env: { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      },
    ],
  ] as const) {
    it.effect(`skips LaunchServices re-registration when ${scenario}`, () => {
      const registration: RegistrationCalls = { commands: [], writtenFiles: [] };

      return withIdentity(
        Effect.gen(function* () {
          const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
          yield* identity.refreshMacBundleRegistration;

          assert.deepEqual(registration.commands, []);
          assert.deepEqual(registration.writtenFiles, []);
        }),
        { registration, environment },
      );
    });
  }
});
