import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/unstable/http/HttpClient";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  PreparedConnection,
} from "./model.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

// The caller stops asking as soon as its question is settled.
const ASK_SERVER_TIMEOUT_MS = 30_000;

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      /** Clock time of the last frame on the new socket. Each one is progress too. */
      readonly lastInboundAt?: RpcSession.RpcSession["lastInboundAt"];
    };

export interface EnvironmentConnectionLease {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    /**
     * Succeeds when the server answers a small public request outside the
     * socket. It says nothing about the sign-in or the server's identity.
     * Never answers for an environment without a real server.
     * Optional so test doubles can omit it.
     */
    readonly askServer?: (
      entry: ConnectionCatalogEntry,
      prepared: PreparedConnection,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/connection/driver/ConnectionDriver") {}

/**
 * Lets a platform serve an environment from an in-process session instead of
 * the network, such as the mobile app's local demo environment. Returning
 * `None` falls through to the normal resolver and socket connection.
 */
export class ConnectionDriverOverride extends Context.Reference<{
  readonly connect: (
    entry: ConnectionCatalogEntry,
  ) => Option.Option<
    Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>
  >;
}>("@cp/client-runtime/connection/driver/ConnectionDriverOverride", {
  defaultValue: () => ({ connect: () => Option.none() }),
}) {}

/**
 * After this many failed header upgrades in a row where a ticket then worked,
 * something between the app and the server drops the header. Tickets are used
 * for that address until the app restarts, so it does not pay for the failed
 * upgrade on every connect. One upgrade that is never answered counts as all of
 * them, because it costs the whole open timeout.
 */
const MAX_FAILED_BEARER_UPGRADES = 2;

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const override = yield* ConnectionDriverOverride;
  const primaryAuth = yield* PrimaryEnvironmentAuth;
  const failedUpgrades = new Map<string, number>();

  const openSession = Effect.fnUntraced(function* (prepared: PreparedConnection) {
    const { socketUpgrade, ...ticketed } = prepared;
    if (socketUpgrade === undefined) {
      return { prepared, session: yield* sessions.connect(prepared) };
    }
    const address = prepared.httpBaseUrl;
    const failures = failedUpgrades.get(address) ?? 0;
    const upgradeFirst = failures < MAX_FAILED_BEARER_UPGRADES;
    if (upgradeFirst) {
      const connectionScope = yield* Effect.scope;
      const attemptScope = yield* Scope.fork(connectionScope);
      const session = yield* sessions.connect(prepared).pipe(Scope.provide(attemptScope));
      const opened = yield* (session.opened ?? Effect.void).pipe(Effect.result);
      if (Result.isSuccess(opened)) {
        failedUpgrades.delete(address);
        return { prepared, session };
      }
      if (opened.failure.reason === "timeout") {
        // A ticket would only add more waiting on a server this slow. Fail like
        // any other silent socket and let the next attempt use a ticket.
        failedUpgrades.set(address, MAX_FAILED_BEARER_UPGRADES);
        return yield* opened.failure;
      }
      // The socket is already closed. Ending its RPC client waits up to a second
      // to cancel requests on it, so the fallback does not wait for that.
      yield* Scope.close(attemptScope, Exit.void).pipe(Effect.forkIn(connectionScope));
    }
    const withTicket = { ...ticketed, socketUrl: yield* socketUpgrade.ticketSocketUrl };
    const session = yield* sessions.connect(withTicket);
    if (upgradeFirst) {
      yield* session.opened ?? Effect.void;
      failedUpgrades.set(address, failures + 1);
    }
    return { prepared: withTicket, session };
  });

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    const overridden = override.connect(entry);
    if (Option.isSome(overridden)) {
      return yield* overridden.value;
    }
    yield* reportProgress({ stage: "preparing" });
    const resolved = yield* resolver.prepare(entry);
    yield* reportProgress({ stage: "opening", prepared: resolved });
    const { prepared, session } = yield* openSession(resolved);
    yield* reportProgress({
      stage: "synchronizing",
      prepared,
      lastInboundAt: session.lastInboundAt,
    });
    yield* session.ready;
    // Keep this last. The sign-in can change after the resolver checked it, while
    // the socket opens, and that socket would then belong to the new one. Nobody
    // has the session yet, so failing here closes it before the app can use it.
    if (target._tag === "PrimaryConnectionTarget" && primaryAuth.confirmSignIn !== undefined) {
      yield* primaryAuth.confirmSignIn;
    }
    return { prepared, session } satisfies EnvironmentConnectionLease;
  });

  const askServer = (entry: ConnectionCatalogEntry, prepared: PreparedConnection) => {
    if (Option.isSome(override.connect(entry))) return Effect.never;
    return fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: prepared.httpBaseUrl,
      timeoutMs: ASK_SERVER_TIMEOUT_MS,
    }).pipe(
      Effect.mapError(mapRemoteEnvironmentError),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.asVoid,
    );
  };

  return ConnectionDriver.of({ connect, askServer });
});

export const layer = Layer.effect(ConnectionDriver, make);
