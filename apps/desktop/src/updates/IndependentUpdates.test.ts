// @effect-diagnostics nodeBuiltinImport:off - Exercise the native boundary with real files in isolated fixtures.
import * as Duration from "effect/Duration";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import { acquireWriter, contact, serveControl } from "@t3tools/shared/independentService";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import { PRIMARY_INSTANCE_ID } from "../backend/DesktopBackendManager.ts";
import { makeIndependentInstance } from "../backend/IndependentBackend.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

const ready = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ready"))),
  ),
);

const install = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  yield* updates.configure;
  return updates.install;
});

it.effect("installs with a disabled, never-started primary and leaves it disabled on failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let starts = 0;
      const primary = yield* makeIndependentInstance(
        {
          id: PRIMARY_INSTANCE_ID,
          label: Effect.succeed("fixture"),
          configResolve: Effect.sync(() => {
            starts++;
            throw Error("Disabled primary must stay stopped");
          }),
        },
        { root: "unused", version: "1.2.3" },
        Effect.succeed(false),
      );
      const harness = makeHarness({
        primary,
        independentReady: true,
        localEnvironmentEnabled: false,
        quitAndInstall: Effect.fail(
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: "latest",
            isSilent: true,
            isForceRunAfter: true,
            cause: Error("fixture failure"),
          }),
        ),
      });
      yield* Effect.gen(function* () {
        const run = yield* install;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* run;
        assert.deepEqual(harness.installSteps, ["reserve", "commit", "quitAndInstall", "release"]);
        assert.equal(starts, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  ).pipe(Effect.provide(ready)),
);

for (const automatic of [true, false]) {
  // oxlint-disable-next-line t3code/no-global-process-runtime
  it.effect.skipIf(process.platform === "win32")(
    automatic
      ? "retains an acknowledged replacement lease through a failed first health check"
      : "refuses installation after losing a real attachment even if the setting changes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* Effect.acquireRelease(
            Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-update-"))),
            (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
          );
          const identity = {
            host: "127.0.0.1",
            port: 3773,
            appId: "fixture",
            tailscaleServeEnabled: false,
            tailscaleServePort: 443,
          };
          yield* Effect.acquireRelease(
            Effect.sync(() => acquireWriter(root)!),
            (db) => Effect.sync(() => db.close()),
          );
          let grants = 0;
          const serve = (version: string) =>
            Effect.acquireRelease(
              Effect.promise(() =>
                serveControl(root, identity, version, {
                  credential: () => "fixture-" + ++grants,
                  resume: async () => {},
                  drain: async () => "blocked",
                  shutdown: () => {},
                }),
              ),
              (server) =>
                Effect.sync(() => {
                  server.close();
                }),
            );
          const control = yield* serve("1.2.3");
          control.markReady();
          const reattached = Promise.withResolvers<void>();
          const failed = Promise.withResolvers<void>();
          let claimed: string | undefined;
          let claims = 0;
          let checks = 0;
          const request: typeof contact = async (...args) => {
            if (claimed && args[1] === "status" && args[2] === claimed && ++checks === 1) {
              failed.resolve();
              throw Error("Transient failure after acknowledged claim");
            }
            if (args[1] === "reattach") claims++;
            const response = await contact(...args);
            if (args[1] === "reattach") claimed = response.lease;
            return response;
          };
          let readyCount = 0;
          let enabled = true;
          const primary = yield* makeIndependentInstance(
            {
              id: PRIMARY_INSTANCE_ID,
              label: Effect.succeed("fixture"),
              onReady: () =>
                Effect.sync(() => {
                  if (++readyCount === 2) reattached.resolve();
                }),
              configResolve: Effect.succeed({
                executablePath: "unused",
                entryPath: "unused",
                cwd: root,
                args: [],
                env: {},
                extendEnv: false,
                httpBaseUrl: new URL("http://127.0.0.1:3773"),
                captureOutput: false,
                preflightFailure: Option.none(),
                bootstrapDelivery: "fd3" as const,
                bootstrap: {
                  ...identity,
                  mode: "desktop" as const,
                  noBrowser: true,
                  t3Home: root,
                  desktopBootstrapToken: "fixture",
                },
              }),
            },
            { root, version: "1.2.3" },
            Effect.sync(() => enabled),
            request,
          );
          yield* primary.start;
          const before = yield* Effect.promise(() => contact(root));
          const first = Option.getOrThrow(yield* primary.currentConfig);
          if (automatic) {
            control.close();
            const replacement = yield* serve("1.2.4");
            replacement.markReady();
            yield* Effect.promise(() => failed.promise);
            assert.isFalse((yield* primary.snapshot).ready);
            assert.isTrue(Option.isNone(yield* primary.currentConfig));
            assert.equal(readyCount, 1);
            yield* Effect.promise(() => reattached.promise);
            assert.equal(checks, 2);
            assert.equal(claims, 1);
            assert.notEqual(
              (yield* Effect.promise(() => contact(root))).generation,
              before.generation,
            );
            assert.equal(grants, 2);
            assert.equal(
              Option.getOrThrow(yield* primary.currentConfig).bootstrap.desktopBootstrapToken,
              "fixture-2",
            );
            yield* primary.stop({ preserveOwner: true });
            assert.isFalse((yield* primary.snapshot).desiredRunning);
            assert.isTrue(Option.isNone(yield* primary.currentConfig));
            return;
          }
          enabled = false;
          yield* Effect.promise(() => contact(root, "attach"));
          const harness = makeHarness({
            primary,
            independentReady: true,
            localEnvironmentEnabled: false,
          });
          yield* Effect.gen(function* () {
            const run = yield* install;
            harness.emit("update-downloaded", { version: "1.2.4" });
            yield* flushCallbacks;
            const result = yield* run;
            assert.equal(result.state.errorContext, "install");
            assert.deepEqual(harness.installSteps, ["reserve", "release"]);
            assert.equal(harness.quitAndInstalls(), 0);
            assert.isFalse((yield* primary.snapshot).ready);
            assert.isFalse(yield* primary.waitForReady(Duration.zero));
            assert.isTrue(Option.isNone(yield* primary.currentConfig));
            enabled = true;
            yield* Effect.all([primary.start, primary.start], { concurrency: "unbounded" });
            const after = yield* Effect.promise(() => contact(root));
            assert.equal(after.generation, before.generation);
            assert.equal(after.pid, before.pid);
            assert.equal(grants, 3);
            assert.isTrue((yield* primary.snapshot).ready);
            assert.isTrue(yield* primary.waitForReady(Duration.zero));
            const fresh = Option.getOrThrow(yield* primary.currentConfig);
            assert.notEqual(
              first.bootstrap.desktopBootstrapToken,
              fresh.bootstrap.desktopBootstrapToken,
            );
          }).pipe(Effect.provide(harness.layer));
        }),
      ).pipe(Effect.provide(ready)),
  );
}
it.effect("keeps a failed start distinct from an intentionally skipped startup", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let enabled = true;
      const primary = yield* makeIndependentInstance(
        {
          id: PRIMARY_INSTANCE_ID,
          label: Effect.succeed("fixture"),
          configResolve: Effect.die(Error("fixture startup failure")),
        },
        { root: "unused", version: "1.2.3" },
        Effect.sync(() => enabled),
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(primary.prepareForUpdate)));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(primary.start)));
      enabled = false;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(primary.prepareForUpdate)));
    }),
  ).pipe(Effect.provide(ready)),
);
