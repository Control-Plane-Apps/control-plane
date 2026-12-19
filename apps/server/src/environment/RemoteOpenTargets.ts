/**
 * RemoteOpenTargets - resolves the SSH hostnames this environment advertises
 * for remote open-in-editor deep links (`vscode://vscode-remote/ssh-remote+…`).
 *
 * The server can only check itself: sshd listening locally, tailscaled
 * reporting a MagicDNS name, and the machine hostname for mDNS. Whether a
 * given name resolves from the viewer's machine is inherently client-side.
 * Targets are ordered most-reachable first (tailnet name works from anywhere
 * on the tailnet; `<hostname>.local` only on the same LAN).
 */
import { type RemoteOpenTarget } from "@t3tools/contracts";
import { HostProcessHostname } from "@t3tools/shared/hostProcess";
import * as NetService from "@t3tools/shared/Net";
import { readTailscaleStatus } from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

const SSH_PORT = 22;
const DEFAULT_CACHE_TTL = Duration.minutes(2);

export interface RemoteOpenTargetsOptions {
  readonly cacheTtl?: Duration.Input;
}

export class RemoteOpenTargets extends Context.Service<
  RemoteOpenTargets,
  {
    readonly resolveTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
  }
>()("t3/environment/RemoteOpenTargets") {}

/** @public Service construction is part of the canonical Effect module API. */
export const makeWithOptions = (options?: RemoteOpenTargetsOptions) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const net = yield* NetService.NetService;
    const cacheTtlMs = Duration.toMillis(
      Duration.fromInputUnsafe(options?.cacheTtl ?? DEFAULT_CACHE_TTL),
    );

    let cached: {
      readonly targets: ReadonlyArray<RemoteOpenTarget>;
      readonly expiresAtMs: number;
    } | null = null;
    let inFlight: Deferred.Deferred<ReadonlyArray<RemoteOpenTarget>> | null = null;

    const probeTargets = (hostname: string) =>
      Effect.gen(function* () {
        // No local sshd means no name can work; advertise nothing so clients
        // render a clear "no SSH route" state instead of links that hang.
        // Check both loopback families: sshd can be bound IPv6-only.
        const sshdListening = yield* Effect.zipWith(
          net.hasListenerOnHost(SSH_PORT, "127.0.0.1"),
          net.hasListenerOnHost(SSH_PORT, "::1"),
          (ipv4, ipv6) => ipv4 || ipv6,
        );
        if (!sshdListening) {
          return [];
        }

        const targets: Array<RemoteOpenTarget> = [];

        // Tailscale absent or down is the common case, not an error.
        const magicDnsName = yield* readTailscaleStatus.pipe(
          Effect.map((status) => status.magicDnsName),
          Effect.orElseSucceed(() => null),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        if (magicDnsName !== null) {
          targets.push({ kind: "tailscale", host: magicDnsName });
        }

        // os.hostname() may already be an FQDN (macOS often reports
        // "Name.local"); mDNS names are always `<first-label>.local`.
        const shortHostname = hostname.split(".")[0]?.trim();
        if (shortHostname !== undefined && shortHostname.length > 0) {
          targets.push({ kind: "mdns", host: `${shortHostname}.local` });
        }

        return targets;
      });

    const startRefresh = (hostname: string) =>
      Effect.gen(function* () {
        if (inFlight !== null) {
          return inFlight;
        }
        const deferred = yield* Deferred.make<ReadonlyArray<RemoteOpenTarget>>();
        inFlight = deferred;
        const refreshEffect = probeTargets(hostname).pipe(
          Effect.catchCause(() =>
            Effect.succeed<ReadonlyArray<RemoteOpenTarget>>(cached?.targets ?? []),
          ),
          Effect.tap((targets) =>
            Effect.gen(function* () {
              const completedAtMs = yield* Clock.currentTimeMillis;
              cached = {
                targets,
                expiresAtMs: completedAtMs + cacheTtlMs,
              };
              yield* Deferred.succeed(deferred, targets);
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              if (inFlight === deferred) {
                inFlight = null;
              }
              yield* Deferred.succeed(deferred, cached?.targets ?? []);
            }),
          ),
        );
        yield* Effect.forkDetach(refreshEffect);
        return deferred;
      });

    const resolveTargets = (): Effect.Effect<ReadonlyArray<RemoteOpenTarget>> =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (cached !== null) {
          if (nowMs >= cached.expiresAtMs && inFlight === null) {
            const hostname = yield* HostProcessHostname;
            yield* startRefresh(hostname);
          }
          return cached.targets;
        }
        const hostname = yield* HostProcessHostname;
        const deferred = yield* startRefresh(hostname);
        return yield* Deferred.await(deferred);
      });

    return RemoteOpenTargets.of({ resolveTargets });
  });

/** @public Service construction is part of the canonical Effect module API. */
export const make = makeWithOptions();

export const layer = Layer.effect(RemoteOpenTargets, make);
