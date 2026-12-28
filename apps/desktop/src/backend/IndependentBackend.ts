// @effect-diagnostics nodeBuiltinImport:off - Native service ownership uses OS processes and filesystem locks.
import { approvedUpgrade, type UpgradeSource } from "./ServiceUpgrade.ts";
import { desktopServiceHealth } from "@cp/shared/desktopServiceHealth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Duration from "effect/Duration";
import type { BackendInstanceSpec, DesktopBackendInstance } from "./DesktopBackendManager.ts";
import { waitForHttpReady } from "./DesktopBackendManager.ts";

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  contact,
  serviceRoot,
  writerPresent,
  type BackendIdentity,
  type ServiceStatus,
} from "@cp/shared/independentService";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import { stageIndependentRuntime } from "./IndependentRuntime.ts";

export interface ServiceLaunch {
  root: string;
  serverVersion?: () => string | null;
  version: string;
  // Retirement is stronger than a compatible desktop attachment. Require an
  // audited source and target pair, including storage and writer compatibility.
  upgradeFrom?: (
    owner: ServiceStatus,
    config: Pick<DesktopBackendStartConfig, "executablePath" | "entryPath">,
  ) => Promise<UpgradeSource | undefined>;
}

export function independentLaunch(env: {
  platform: string;
  isPackaged: boolean;
  isDevelopment: boolean;
  baseDir: string;
  appVersion: string;
}): ServiceLaunch | undefined {
  if (env.platform !== "darwin" || !env.isPackaged || env.isDevelopment) return;
  const root = serviceRoot(env.baseDir);
  // An updater relaunch need not inherit the original shell environment.
  if (
    process.env.CPLANE_DESKTOP_INDEPENDENT_SERVICE !== "1" &&
    !(NodeFS.existsSync(NodePath.join(root, "key")) && writerPresent(root))
  )
    return;
  return {
    root,
    version: env.appVersion,
    upgradeFrom: (owner, config) => approvedUpgrade(root, env.appVersion, owner, config),
  };
}

export async function discoverOwner(root: string, timeout = 60000) {
  const deadline = performance.now() + timeout;
  while (writerPresent(root)) {
    try {
      const info = await contact(root);
      if (info.ready) return info;
    } catch (error) {
      if (
        !["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    if (performance.now() > deadline)
      throw Error("Desktop service holds the writer lock but is unavailable");
    await NodeTimersPromises.setTimeout(100);
  }
  return undefined;
}

export async function verifiedServerVersion(root: string, owner: ServiceStatus | undefined) {
  if (!owner?.ready) return null;
  const current = await contact(root, "status", owner.lease).catch(() => undefined);
  return current?.ready &&
    current.generation === owner.generation &&
    current.version === owner.version
    ? current.version
    : null;
}

function checkIdentity(expected: BackendIdentity, actual: ServiceStatus) {
  if (
    expected.port !== actual.port ||
    expected.host !== actual.host ||
    expected.appId !== actual.appId ||
    expected.tailscaleServeEnabled !== actual.tailscaleServeEnabled ||
    expected.tailscaleServePort !== actual.tailscaleServePort
  )
    throw Error("Running service configuration differs. Refusing to start another writer.");
}

class CandidateExited extends Error {}

export async function launchStaged(
  config: DesktopBackendStartConfig,
  launch: ServiceLaunch,
  runtime: Awaited<ReturnType<typeof stageIndependentRuntime>>,
) {
  const {
    desktopTelemetryFd: _data,
    desktopTelemetryControlFd: _control,
    resourceMonitorPath,
    ...bootstrap
  } = config.bootstrap;
  const child = NodeChildProcess.spawn(
    runtime.executablePath,
    [runtime.entryPath, "--bootstrap-fd", "3"],
    {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "pipe"],
      cwd: config.cwd,
      env: {
        ...(config.extendEnv ? process.env : {}),
        ...config.env,
        ELECTRON_RUN_AS_NODE: "1",
        CPLANE_DESKTOP_INDEPENDENT_SERVICE: undefined,
        CPLANE_DESKTOP_WRITER_ROOT: bootstrap.t3Home,
        CPLANE_INDEPENDENT_AGENT_SERVICE: "1",
        CPLANE_DESKTOP_RUNTIME_VERSION: launch.version,
      },
    },
  );
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  const fd = child.stdio[3];
  if (!fd || !("end" in fd)) throw Error("Missing private bootstrap descriptor");
  fd.on("error", () => {
    failed = true;
  });
  fd.end(
    JSON.stringify({
      ...bootstrap,
      ...(resourceMonitorPath
        ? {
            resourceMonitorPath: NodePath.join(
              runtime.resourcesPath,
              "resource-monitor",
              "t3-resource-monitor",
            ),
          }
        : {}),
    }) + "\n",
  );
  child.unref();
  const deadline = performance.now() + 60000;
  while (performance.now() < deadline) {
    await NodeTimersPromises.setTimeout(100);
    const owner = await discoverOwner(launch.root, Math.max(0, deadline - performance.now()));
    if (owner) return owner;
    if (child.exitCode !== null || child.signalCode !== null || (failed && !child.pid))
      throw new CandidateExited("Desktop service exited before readiness");
    if (failed) break;
  }
  throw Error("Private desktop service did not become ready");
}

export async function connectIndependent(
  config: DesktopBackendStartConfig,
  launch: ServiceLaunch,
  recover = false,
) {
  const { root, version } = launch;
  const expected = { ...config.bootstrap, appId: config.bootstrap.appId ?? "" };
  let current = await discoverOwner(root);
  if (current) checkIdentity(expected, current);
  const stage = () =>
    stageIndependentRuntime({
      root,
      version,
      executablePath: config.executablePath,
      entryPath: config.entryPath,
    });
  if (!current) {
    if (recover) throw Error("No authenticated service to reattach");
    current = await launchStaged(config, launch, await stage());
    checkIdentity(expected, current);
  }
  let session = await contact(root, "attach");
  if (session.generation !== current.generation) throw Error("Service changed during attachment");
  // Desktop updates never request a service upgrade by default. An explicitly
  // requested compatible upgrade can retire the old owner only behind its barrier.
  const previous = recover ? undefined : await launch.upgradeFrom?.(current, config);
  if (
    previous &&
    previous.version === current.version &&
    current.version !== version &&
    session.lease
  ) {
    const rollback = await stageIndependentRuntime({ root, ...previous });
    const staged = await stage();
    await previous.verify(rollback, "source");
    await previous.verify(staged, "target");
    const retirement = (await previous.permitted())
      ? await contact(root, "retire", session.lease)
      : undefined;
    if (retirement?.result === "stopping") {
      await waitForRelease(root, current.generation);
      const restore = async () => {
        if (writerPresent(root)) throw Error("Rollback blocked by a new owner");
        await previous.verify(rollback, "source");
        if (!(await previous.permitted())) throw Error("Rollback authorization revoked");
        const restored = await launchStaged(config, { root, version: previous.version }, rollback);
        checkIdentity(expected, restored);
        if (restored.version !== previous.version) throw Error("Unverified rollback owner");
        return restored;
      };
      const verified = await previous.verify(staged, "target").then(
        () => true,
        () => false,
      );
      const next =
        !verified || !(await previous.permitted())
          ? await restore()
          : await launchStaged(config, launch, staged).catch(async (error) => {
              // A timeout or a lost acknowledgement is ambiguous. Only a proven
              // exit with a free writer lock permits the audited previous runtime.
              if (!(error instanceof CandidateExited) || writerPresent(root)) throw error;
              return restore();
            });
      checkIdentity(expected, next);
      session = await contact(root, "attach");
      if (session.generation !== next.generation || session.version !== next.version)
        throw Error("Unexpected service generation");
    }
  }
  checkIdentity(expected, session);
  if (!session.credential || !session.lease) throw Error("Service did not issue a desktop lease");
  return { ...session, credential: session.credential, lease: session.lease };
}

async function waitForRelease(root: string, generation: string) {
  const deadline = performance.now() + 15000;
  while (writerPresent(root)) {
    if (performance.now() > deadline) throw Error("Previous service has not released ownership");
    const owner = await contact(root).catch(() => undefined);
    if (owner && owner.generation !== generation) throw Error("Another service won ownership");
    await NodeTimersPromises.setTimeout(100);
  }
}

export const makeIndependentInstance = Effect.fn("desktop.independent.instance")(function* (
  spec: BackendInstanceSpec,
  launch: ServiceLaunch,
  localEnabled: Effect.Effect<boolean> = Effect.succeed(true),
  request: typeof contact = contact,
) {
  const mutex = yield* Semaphore.make(1);
  let updating = false;
  let startAttempted = false;
  let recovering = false;
  let current:
    | {
        pending: boolean;
        config: DesktopBackendStartConfig;
        session: Awaited<ReturnType<typeof connectIndependent>>;
        health: ReturnType<typeof desktopServiceHealth>;
      }
    | undefined;
  launch.serverVersion = () => (current?.pending ? null : (current?.health.version() ?? null));
  const healthy = () => !current?.pending && current?.health.version() != null;
  const ready = yield* Effect.context<import("effect/unstable/http/HttpClient").HttpClient>();
  type Session = Awaited<ReturnType<typeof connectIndependent>>;
  let detach = 0;
  function track(
    config: DesktopBackendStartConfig,
    session: Session,
    automatic = false,
  ): Effect.Effect<void> {
    return Effect.gen(function* () {
      const epoch = detach;
      const health = desktopServiceHealth(
        launch.root,
        session,
        request,
        (candidate, signal) =>
          Effect.runPromise(
            mutex.withPermits(1)(
              Effect.gen(function* () {
                const valid = () =>
                  !signal.aborted && epoch === detach && !updating && current?.session === session;
                if (!valid() || !(yield* localEnabled) || !valid()) return "deferred" as const;
                const expected = { ...config.bootstrap, appId: config.bootstrap.appId ?? "" };
                checkIdentity(expected, candidate);
                const next = yield* Effect.promise(() =>
                  request(launch.root, "reattach", candidate.generation, undefined, signal),
                );
                checkIdentity(expected, next);
                if (
                  !valid() ||
                  !next.ready ||
                  !next.lease ||
                  !next.credential ||
                  next.generation !== candidate.generation ||
                  next.pid !== candidate.pid ||
                  next.version !== candidate.version
                )
                  return;
                yield* track(
                  config,
                  { ...next, credential: next.credential, lease: next.lease },
                  true,
                );
              }),
            ),
          ),
        () => {
          if (current?.session !== session || !current.pending) return;
          Effect.runFork(
            mutex.withPermits(1)(
              Effect.gen(function* () {
                if (
                  epoch !== detach ||
                  current?.session !== session ||
                  !current.pending ||
                  !current.health.version()
                )
                  return;
                current.pending = false;
                yield* spec.onReady?.(config.httpBaseUrl) ?? Effect.void;
              }),
            ),
          );
        },
      );
      yield* Effect.promise(() => health.check()).pipe(
        Effect.onInterrupt(() => Effect.sync(health.stop)),
        Effect.flatMap((valid) => {
          // An acknowledged claim cannot be replayed. Keep its monitor alive
          // through transient probe failures, with no public credentials yet.
          if ((!valid && !automatic) || epoch !== detach) {
            health.stop();
            return Effect.die(Error("Service changed during startup"));
          }
          current?.health.stop();
          recovering = false;
          current = {
            pending: !valid,
            config: {
              ...config,
              bootstrap: { ...config.bootstrap, desktopBootstrapToken: session.credential },
            },
            session,
            health,
          };
          return Effect.void;
        }),
      );
      if (!current?.pending) yield* spec.onReady?.(config.httpBaseUrl) ?? Effect.void;
    });
  }
  const start = mutex.withPermits(1)(
    Effect.gen(function* () {
      startAttempted = true;
      updating = false;
      if (current) {
        const { health } = current;
        if ((yield* Effect.promise(() => health.check())) || current.pending) return;
        health.stop();
        current = undefined;
        recovering = true;
        yield* spec.onShutdown?.() ?? Effect.void;
      }
      if (recovering && !(yield* localEnabled)) return;
      const config = yield* spec.configResolve.pipe(Effect.orDie);
      const session = yield* Effect.promise(() => connectIndependent(config, launch, recovering));
      yield* waitForHttpReady({ ...config, timeout: Duration.minutes(1) }).pipe(
        Effect.provide(ready),
        Effect.orDie,
      );
      yield* track(config, session);
    }),
  );
  const prepareForUpdate = mutex.withPermits(1)(
    Effect.gen(function* () {
      // The pool registers the primary before settings load. Only a deliberately
      // skipped startup can omit the service check, never a failed or lost attach.
      if (!startAttempted && !(yield* localEnabled)) return;
      if (!current) return yield* Effect.die(Error("No attached desktop service"));
      const { health } = current;
      if (!(yield* Effect.promise(() => health.check())))
        return yield* Effect.die(Error("Cannot update without a verified running service"));
      updating = true;
    }),
  );
  const stop = (options?: {
    readonly preserveOwner?: boolean;
    readonly timeout?: Duration.Duration;
  }) =>
    Effect.suspend(() => {
      detach++;
      return mutex.withPermits(1)(
        Effect.gen(function* () {
          recovering = false;
          const active = current;
          if (!active) return;
          active.health.stop();
          current = undefined;
          if (!updating && !options?.preserveOwner) {
            // Never signal a PID from disk. Only the most recent attachment's
            // private lease may request intentional shutdown.
            yield* Effect.tryPromise(() => contact(launch.root, "quit", active.session.lease)).pipe(
              Effect.catch(() => Effect.logWarning("Independent service did not confirm quit")),
            );
          }
          yield* spec.onShutdown?.() ?? Effect.void;
        }),
      );
    });
  // Only an explicit stop owns quit. A startup failure or unexpected scope
  // exit in the replacement desktop must leave a healthy owner available.
  yield* Effect.addFinalizer(() => stop({ preserveOwner: true }));
  return {
    id: spec.id,
    label: spec.label,
    start,
    stop,
    prepareForUpdate,
    cancelUpdate: mutex.withPermits(1)(
      Effect.sync(() => {
        updating = false;
      }),
    ),
    renewCredential: mutex.withPermits(1)(
      Effect.gen(function* () {
        const active = current;
        if (!active || !healthy()) return false;
        const { generation, lease } = active.session;
        const next = yield* Effect.tryPromise(() => request(launch.root, "renew", lease)).pipe(
          Effect.option,
        );
        if (Option.isNone(next) || next.value.generation !== generation) return false;
        const { credential } = next.value;
        if (!credential || current !== active) return false;
        const { config } = active;
        active.config = {
          ...config,
          bootstrap: { ...config.bootstrap, desktopBootstrapToken: credential },
        };
        return true;
      }),
    ),
    currentConfig: Effect.sync(() => Option.fromNullishOr(healthy() ? current?.config : undefined)),
    snapshot: Effect.sync(() => ({
      desiredRunning: !!current || recovering,
      ready: healthy(),
      activePid: Option.fromNullishOr(healthy() ? current?.session.pid : undefined),
      restartAttempt: 0,
      restartScheduled: false,
    })),
    waitForReady: (_timeout: Duration.Duration) => Effect.sync(healthy),
  } satisfies DesktopBackendInstance;
});
