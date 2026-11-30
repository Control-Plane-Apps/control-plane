import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { NetworkStatus } from "./model.ts";

export class Connectivity extends Context.Service<
  Connectivity,
  {
    readonly status: Effect.Effect<NetworkStatus>;
    readonly changes: Stream.Stream<NetworkStatus>;
  }
>()("@t3tools/client-runtime/connection/connectivity") {}

const make = (service: Connectivity["Service"]) => Connectivity.of(service);

export const layer = (service: Connectivity["Service"]) =>
  Layer.succeed(Connectivity, make(service));

/**
 * Holds back an "offline" report until it has lasted `settle`. A phone's path
 * monitor reports "not connected" for a moment while it changes cell or brings
 * a VPN interface back, and acting on that tears down a socket that would have
 * carried on. Any newer report replaces a held one; other reports pass at once.
 */
export const settleOffline = <E, R>(
  changes: Stream.Stream<NetworkStatus, E, R>,
  settle: Duration.Input,
): Stream.Stream<NetworkStatus, E, R> =>
  changes.pipe(
    Stream.switchMap((status) =>
      status === "offline"
        ? Stream.fromEffect(Effect.sleep(settle).pipe(Effect.as(status)))
        : Stream.succeed(status),
    ),
  );
