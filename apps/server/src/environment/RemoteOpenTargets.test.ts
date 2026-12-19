import { it } from "@effect/vitest";
import { HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as RemoteOpenTargets from "./RemoteOpenTargets.ts";

const encoder = new TextEncoder();

const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});
const INITIAL_TAILSCALE_STATUS_JSON =
  '{"Self":{"DNSName":"initial.tail1234.ts.net.","TailscaleIPs":["100.64.1.2"]}}';
const REFRESHED_TAILSCALE_STATUS_JSON =
  '{"Self":{"DNSName":"refreshed.tail1234.ts.net.","TailscaleIPs":["100.64.1.2"]}}';

const makeChildHandle = (input: { readonly exitCode: number; readonly stdout: string }) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(99_999_999),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(input.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

/** Spawner whose `tailscale status --json` exits with the given output. */
const spawnerLayer = (input: { readonly exitCode: number; readonly stdout: string }) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.succeed(makeChildHandle(input))),
  );

const netLayer = (input: { readonly ipv4: boolean; readonly ipv6: boolean }) =>
  Layer.succeed(NetService.NetService, {
    canListenOnHost: () => Effect.succeed(true),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    hasListenerOnHost: (_port, host) => Effect.succeed(host === "::1" ? input.ipv6 : input.ipv4),
    reserveLoopbackPort: () => Effect.succeed(40_000),
    findAvailablePort: (preferred) => Effect.succeed(preferred),
  });

const resolveTargets = (input: {
  readonly sshd: { readonly ipv4: boolean; readonly ipv6: boolean };
  readonly tailscale: { readonly exitCode: number; readonly stdout: string };
  readonly hostname: string;
}) =>
  Effect.flatMap(RemoteOpenTargets.RemoteOpenTargets, (service) => service.resolveTargets()).pipe(
    Effect.provideService(HostProcessHostname, input.hostname),
    Effect.provide(
      RemoteOpenTargets.layer.pipe(
        Layer.provide(Layer.mergeAll(netLayer(input.sshd), spawnerLayer(input.tailscale))),
      ),
    ),
  );

const TAILSCALE_UP = { exitCode: 0, stdout: TAILSCALE_STATUS_JSON };
const TAILSCALE_DOWN = { exitCode: 1, stdout: "" };

describe("RemoteOpenTargets", () => {
  it.effect("advertises nothing when no sshd accepts on either loopback", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: false },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
      });
      expect(targets).toEqual([]);
    }),
  );

  it.effect("orders the tailnet name before the mDNS name", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: true, ipv6: true },
        tailscale: TAILSCALE_UP,
        hostname: "bb-1",
      });
      expect(targets).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net" },
        { kind: "mdns", host: "bb-1.local" },
      ]);
    }),
  );

  it.effect("accepts an sshd bound to IPv6 loopback only", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: false, ipv6: true },
        tailscale: TAILSCALE_DOWN,
        hostname: "bb-1",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local" }]);
    }),
  );

  it.effect("falls back to mDNS alone when tailscale is unavailable", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: true, ipv6: false },
        tailscale: TAILSCALE_DOWN,
        hostname: "bb-1",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local" }]);
    }),
  );

  it.effect("shortens an FQDN hostname to its first label for mDNS", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargets({
        sshd: { ipv4: true, ipv6: true },
        tailscale: TAILSCALE_DOWN,
        hostname: "bb-1.example.com",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "bb-1.local" }]);
    }),
  );

  it.effect("caches resolved targets within TTL and deduplicates concurrent cold callers", () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      let listenerProbeCount = 0;
      const gate = yield* Deferred.make<void>();

      const service = yield* RemoteOpenTargets.makeWithOptions({
        cacheTtl: Duration.minutes(2),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(NetService.NetService, {
              canListenOnHost: () => Effect.succeed(true),
              isPortAvailableOnLoopback: () => Effect.succeed(true),
              hasListenerOnHost: () =>
                Effect.sync(() => {
                  listenerProbeCount += 1;
                  return true;
                }),
              reserveLoopbackPort: () => Effect.succeed(40_000),
              findAvailablePort: (preferred) => Effect.succeed(preferred),
            }),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.gen(function* () {
                  spawnCount += 1;
                  yield* Deferred.await(gate);
                  return makeChildHandle(TAILSCALE_UP);
                }),
              ),
            ),
          ),
        ),
      );

      const first = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"), Effect.forkChild);
      const second = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"), Effect.forkChild);

      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const [r1, r2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      expect(r1).toEqual([
        { kind: "tailscale", host: "bb-1.tail1234.ts.net" },
        { kind: "mdns", host: "bb-1.local" },
      ]);
      expect(r2).toEqual(r1);
      expect(spawnCount).toBe(1);
      expect(listenerProbeCount).toBe(2);

      // Within TTL, subsequent calls return cached value immediately without probing.
      yield* TestClock.adjust(Duration.seconds(60));
      const r3 = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"));
      expect(r3).toEqual(r1);
      expect(spawnCount).toBe(1);
      expect(listenerProbeCount).toBe(2);
    }),
  );

  it.effect("serves stale targets immediately while refreshing in the background after TTL", () =>
    Effect.gen(function* () {
      let spawnCount = 0;
      const refreshGate = yield* Deferred.make<void>();
      const refreshStarted = yield* Deferred.make<void>();

      const service = yield* RemoteOpenTargets.makeWithOptions({
        cacheTtl: Duration.minutes(2),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            netLayer({ ipv4: true, ipv6: false }),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.gen(function* () {
                  spawnCount += 1;
                  if (spawnCount === 1) {
                    return makeChildHandle({
                      exitCode: 0,
                      stdout: INITIAL_TAILSCALE_STATUS_JSON,
                    });
                  }
                  yield* Deferred.succeed(refreshStarted, undefined);
                  yield* Deferred.await(refreshGate);
                  return makeChildHandle({
                    exitCode: 0,
                    stdout: REFRESHED_TAILSCALE_STATUS_JSON,
                  });
                }),
              ),
            ),
          ),
        ),
      );

      const initial = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"));
      expect(initial).toEqual([
        { kind: "tailscale", host: "initial.tail1234.ts.net" },
        { kind: "mdns", host: "bb-1.local" },
      ]);
      expect(spawnCount).toBe(1);

      // Expire the cache and call twice while the background refresh is blocked.
      yield* TestClock.adjust(Duration.minutes(2));
      const stale1 = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"));
      const stale2 = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"));
      expect(stale1).toEqual(initial);
      expect(stale2).toEqual(initial);

      // Background refresh started once (deduped) without blocking callers.
      yield* Deferred.await(refreshStarted);
      expect(spawnCount).toBe(2);

      // Release the background refresh and verify subsequent reads see fresh targets.
      yield* Deferred.succeed(refreshGate, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const updated = yield* service
        .resolveTargets()
        .pipe(Effect.provideService(HostProcessHostname, "bb-1"));
      expect(updated).toEqual([
        { kind: "tailscale", host: "refreshed.tail1234.ts.net" },
        { kind: "mdns", host: "bb-1.local" },
      ]);
      expect(spawnCount).toBe(2);
    }),
  );
});
