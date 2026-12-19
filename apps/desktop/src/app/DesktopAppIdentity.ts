import { desktopProfileDirs, selectDesktopProfileDir } from "@t3tools/shared/home";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const COMMIT_HASH_DISPLAY_LENGTH = 12;
const MACOS_LSREGISTER_PATH =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const MACOS_LSREGISTER_MARKER_FILENAME = "macos-lsregister-bundle";

const { logWarning } = makeComponentLogger("desktop-app-identity");

const AppPackageMetadata = Schema.Struct({
  t3codeCommitHash: Schema.optional(Schema.String),
});
const decodeAppPackageMetadata = Schema.decodeEffect(Schema.fromJsonString(AppPackageMetadata));

export class DesktopUserDataPathResolutionError extends Schema.TaggedError<DesktopUserDataPathResolutionError>()(
  "DesktopUserDataPathResolutionError",
  {
    legacyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to inspect legacy desktop user-data path at "${this.legacyPath}".`;
  }
}

export class DesktopAppIdentity extends Context.Service<
  DesktopAppIdentity,
  {
    readonly resolveUserDataPath: Effect.Effect<string, DesktopUserDataPathResolutionError>;
    readonly configure: Effect.Effect<void>;
    readonly refreshMacBundleRegistration: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopAppIdentity") {}

const normalizeCommitHash = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return COMMIT_HASH_PATTERN.test(trimmed)
    ? Option.some(trimmed.slice(0, COMMIT_HASH_DISPLAY_LENGTH).toLowerCase())
    : Option.none();
};

export function resolveMacAppBundlePath(resourcesPath: string): Option.Option<string> {
  const normalized = resourcesPath.replace(/\/+$/, "");
  const suffix = "/Contents/Resources";
  if (!normalized.endsWith(suffix)) {
    return Option.none();
  }
  const bundlePath = normalized.slice(0, -suffix.length);
  const basename = bundlePath.slice(bundlePath.lastIndexOf("/") + 1);
  return basename.endsWith(".app") && basename.length > ".app".length
    ? Option.some(bundlePath)
    : Option.none();
}

export const resolveUserDataPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const dirs = desktopProfileDirs({
    appDataDirectory: environment.appDataDirectory,
    isDevelopment: environment.isDevelopment,
    join: environment.path.join,
  });
  const legacyPathExists = yield* fileSystem.exists(dirs.legacy).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopUserDataPathResolutionError({
          legacyPath: dirs.legacy,
          cause,
        }),
    ),
  );
  // Only the R1 move creates a `cplane` profile; if it cannot be inspected,
  // keep today's profile rather than fail startup.
  const cplanePathExists = yield* fileSystem
    .exists(dirs.cplane)
    .pipe(Effect.orElseSucceed(() => false));
  return selectDesktopProfileDir(dirs, { cplane: cplanePathExists, legacy: legacyPathExists });
}).pipe(Effect.withSpan("desktop.appIdentity.resolveUserDataPath"));

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronApp = yield* ElectronApp.ElectronApp;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const commitHashCache = yield* Ref.make<Option.Option<Option.Option<string>>>(Option.none());

  const resolveEmbeddedCommitHash = Effect.gen(function* () {
    const packageJsonPath = environment.path.join(environment.appRoot, "package.json");
    const raw = yield* fileSystem.readFileString(packageJsonPath).pipe(Effect.option);
    return yield* Option.match(raw, {
      onNone: () => Effect.succeed(Option.none<string>()),
      onSome: (value) =>
        decodeAppPackageMetadata(value).pipe(
          Effect.map((parsed) =>
            Option.fromNullishOr(parsed.t3codeCommitHash).pipe(Option.flatMap(normalizeCommitHash)),
          ),
          Effect.orElseSucceed(() => Option.none<string>()),
        ),
    });
  });

  const resolveAboutCommitHash = Effect.gen(function* () {
    const cached = yield* Ref.get(commitHashCache);
    if (Option.isSome(cached)) {
      return cached.value;
    }

    const override = Option.flatMap(environment.commitHashOverride, normalizeCommitHash);
    if (Option.isSome(override)) {
      yield* Ref.set(commitHashCache, Option.some(override));
      return override;
    }

    if (!environment.isPackaged) {
      const empty = Option.none<string>();
      yield* Ref.set(commitHashCache, Option.some(empty));
      return empty;
    }

    const commitHash = yield* resolveEmbeddedCommitHash;
    yield* Ref.set(commitHashCache, Option.some(commitHash));
    return commitHash;
  });

  const userDataPath = resolveUserDataPath.pipe(
    Effect.provide(
      yield* Effect.context<DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem>(),
    ),
  );

  const configure = Effect.gen(function* () {
    const commitHash = yield* resolveAboutCommitHash;
    yield* electronApp.setName(environment.displayName);
    yield* electronApp.setAboutPanelOptions({
      applicationName: environment.displayName,
      applicationVersion: environment.appVersion,
      version: Option.getOrElse(commitHash, () => "unknown"),
    });

    if (environment.platform === "win32") {
      yield* electronApp.setAppUserModelId(environment.appUserModelId);
    }

    // Unpackaged runs only. A packaged bundle already carries its icon in
    // Info.plist, so setting the dock tile again changes nothing except to
    // overwrite a custom icon the user attached to the app themselves.
    if (environment.platform === "darwin" && !environment.isPackaged) {
      const iconPaths = yield* assets.iconPaths;
      yield* Option.match(iconPaths.png, {
        onNone: () => Effect.void,
        onSome: electronApp.setDockIcon,
      });
    }
  }).pipe(Effect.withSpan("desktop.appIdentity.configure"));

  // After an in-place Squirrel.Mac auto-update (same CFBundleIdentifier and
  // path), macOS LaunchServices can keep stale metadata/icon records for the
  // bundle. Re-register once per version/path change without blocking startup.
  const refreshMacBundleRegistration = Effect.gen(function* () {
    if (environment.platform !== "darwin" || !environment.isPackaged || environment.isDevelopment) {
      return;
    }
    const bundlePath = resolveMacAppBundlePath(environment.resourcesPath);
    if (Option.isNone(bundlePath)) {
      return;
    }
    const markerPath = environment.path.join(
      environment.stateDir,
      MACOS_LSREGISTER_MARKER_FILENAME,
    );
    const expectedMarker = `${environment.appVersion}\n${bundlePath.value}\n`;
    const currentMarker = yield* fileSystem
      .readFileString(markerPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (currentMarker === expectedMarker) {
      return;
    }

    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const command = ChildProcess.make(MACOS_LSREGISTER_PATH, ["-f", bundlePath.value], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        const handle = yield* spawner.spawn(command);
        return yield* handle.exitCode;
      }),
    );
    if (Number(exitCode) !== 0) {
      yield* logWarning("failed to refresh macOS LaunchServices registration", {
        bundlePath: bundlePath.value,
        exitCode: Number(exitCode),
      });
      return;
    }

    yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(markerPath, expectedMarker);
  }).pipe(
    Effect.catch((error) =>
      logWarning("failed to refresh macOS LaunchServices registration", { error }),
    ),
    Effect.withSpan("desktop.appIdentity.refreshMacBundleRegistration"),
  );

  return DesktopAppIdentity.of({
    resolveUserDataPath: userDataPath,
    configure,
    refreshMacBundleRegistration,
  });
});

export const layer = Layer.effect(DesktopAppIdentity, make);
