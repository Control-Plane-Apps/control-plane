import type {
  AuthClientPresentationMetadata,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
} from "@cp/contracts";
import { withRelayClientTracing } from "@cp/shared/relayTracing";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { appendClientConnectionParams } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  SshConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  credentialMissingError,
  environmentMismatchError,
  mapRemoteEnvironmentError,
  profileMissingError,
  signInEndedError,
} from "./errors.ts";
import {
  GitHubRoutingPermissions,
  gitHubRoutingConnectionKey,
} from "./githubRoutingPermissions.ts";
import type {
  BearerConnectionTarget,
  ConnectionTarget,
  PreparedConnection,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  pairedConnectionId,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/connection/resolver/ConnectionResolver") {}

export const DESCRIPTOR_CACHE_TTL_MS = 5 * 60_000;

interface CachedDescriptor {
  readonly httpBaseUrl: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly validatedAtEpochMs: number;
}

interface BrokerPreparedConnection {
  readonly prepared: PreparedConnection;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

const isBearerProfile = Schema.is(BearerConnectionProfile);
const isSshProfile = Schema.is(SshConnectionProfile);
const isBearerCredential = Schema.is(BearerConnectionCredential);

function primarySocketUrl(
  target: PrimaryConnectionTarget,
  clientMetadata: AuthClientPresentationMetadata | undefined,
): string {
  const url = new URL(target.wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  appendClientConnectionParams(url, clientMetadata, "direct");
  return url.toString();
}

const makePrimaryBroker = Effect.fn("clientRuntime.connection.broker.makePrimary")(function* () {
  const auth = yield* ClientCapabilities.PrimaryEnvironmentAuth;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const preparedBefore = yield* Ref.make(false);
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.primary")(function* (
    target: PrimaryConnectionTarget,
  ): Effect.fn.Return<BrokerPreparedConnection, ConnectionAttemptError> {
    const bearerToken = yield* auth.bearerToken;
    if (Option.isNone(bearerToken)) {
      // The app only starts once signed in, so the first attempt needs no check.
      const reconnecting = yield* Ref.getAndSet(preparedBefore, true);
      if (reconnecting && auth.hasSession !== undefined && !(yield* auth.hasSession)) {
        return yield* signInEndedError();
      }
      return {
        prepared: {
          environmentId: target.environmentId,
          label: target.label,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: primarySocketUrl(target, presentation.metadata),
          httpAuthorization: null,
          target,
        },
      };
    }

    const authorize = (token: string) =>
      remote.authorizeBearer({
        expectedEnvironmentId: target.environmentId,
        httpBaseUrl: target.httpBaseUrl,
        wsBaseUrl: target.wsBaseUrl,
        bearerToken: token,
        connectionMethod: "direct",
      });
    const authorized = yield* authorize(bearerToken.value).pipe(
      Effect.catchTag("ConnectionBlockedError", (refused) =>
        Effect.gen(function* () {
          const replace = auth.replaceBearerToken;
          if (refused.reason !== "authentication" || !replace) return yield* refused;
          // The session ended while this window was connected. One new one, asked for once.
          const next = yield* replace(bearerToken.value);
          if (Option.isNone(next) || next.value === bearerToken.value) return yield* refused;
          return yield* authorize(next.value);
        }),
      ),
    );
    return {
      prepared: {
        environmentId: authorized.environmentId,
        label: authorized.label,
        httpBaseUrl: authorized.httpBaseUrl,
        socketUrl: authorized.socketUrl,
        httpAuthorization: authorized.httpAuthorization,
        target,
      },
      ...(authorized.descriptor === undefined ? {} : { descriptor: authorized.descriptor }),
    };
  });
});

const makeBearerBroker = Effect.fn("clientRuntime.connection.broker.makeBearer")(function* () {
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.bearer")(function* (
    entry: ConnectionCatalogEntry & { readonly target: BearerConnectionTarget },
  ): Effect.fn.Return<BrokerPreparedConnection, ConnectionAttemptError> {
    const target = entry.target;
    const profile = yield* Option.match(entry.profile, {
      onNone: () => Effect.fail(profileMissingError(target.connectionId)),
      onSome: Effect.succeed,
    });
    if (!isBearerProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `Connection profile ${target.connectionId} is not a bearer connection.`,
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    const credential = yield* credentials.get(target.connectionId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(credentialMissingError(target.connectionId)),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (!isBearerCredential(credential)) {
      return yield* credentialMissingError(target.connectionId);
    }
    // Shared by the first ticket request and the one after a failed header upgrade.
    const reportEndedSignIn = (error: ConnectionAttemptError) =>
      error.reason === "authentication" &&
      target.connectionId === pairedConnectionId(target.environmentId)
        ? signInEndedError(error.traceId)
        : error;
    const authorized = yield* remote
      .authorizeBearer({
        expectedEnvironmentId: target.environmentId,
        httpBaseUrl: profile.httpBaseUrl,
        wsBaseUrl: profile.wsBaseUrl,
        bearerToken: credential.token,
        connectionMethod: "direct",
        allowSocketUpgrade: true,
      })
      .pipe(Effect.mapError(reportEndedSignIn));
    return {
      prepared: {
        environmentId: authorized.environmentId,
        label: authorized.label,
        httpBaseUrl: authorized.httpBaseUrl,
        socketUrl: authorized.socketUrl,
        ...(authorized.socketUpgrade === undefined
          ? {}
          : {
              socketUpgrade: {
                ...authorized.socketUpgrade,
                ticketSocketUrl: authorized.socketUpgrade.ticketSocketUrl.pipe(
                  Effect.mapError(reportEndedSignIn),
                ),
              },
            }),
        httpAuthorization: authorized.httpAuthorization,
        target,
      },
      ...(authorized.descriptor === undefined ? {} : { descriptor: authorized.descriptor }),
    };
  });
});

const makeRelayBroker = Effect.fn("clientRuntime.connection.broker.makeRelay")(function* () {
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fnUntraced(
    function* (
      target: RelayConnectionTarget,
      includeDescriptor: boolean,
    ): Effect.fn.Return<BrokerPreparedConnection, ConnectionAttemptError> {
      const authorized = yield* remote.authorizeDpop({
        expectedEnvironmentId: target.environmentId,
        ...(includeDescriptor ? { includeDescriptor: true } : {}),
      });
      return {
        prepared: {
          environmentId: authorized.environmentId,
          label: authorized.label,
          httpBaseUrl: authorized.httpBaseUrl,
          socketUrl: authorized.socketUrl,
          httpAuthorization: authorized.httpAuthorization,
          target,
        },
        ...(authorized.descriptor === undefined ? {} : { descriptor: authorized.descriptor }),
      };
    },
    Effect.withSpan("clientRuntime.connection.broker.relay"),
    withRelayClientTracing,
  );
});

const makeSshBroker = Effect.fn("clientRuntime.connection.broker.makeSsh")(function* () {
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.ssh")(function* (
    entry: ConnectionCatalogEntry & { readonly target: SshConnectionTarget },
  ): Effect.fn.Return<BrokerPreparedConnection, ConnectionAttemptError> {
    const target = entry.target;
    const profile = yield* Option.match(entry.profile, {
      onNone: () => Effect.fail(profileMissingError(target.connectionId)),
      onSome: Effect.succeed,
    });
    if (!isSshProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `Connection profile ${target.connectionId} is not an SSH connection.`,
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    const prepared = yield* ssh.prepare({
      connectionId: target.connectionId,
      expectedEnvironmentId: target.environmentId,
      target: profile.target,
    });
    const preparedProfile = new SshConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: profile.environmentId,
      label: profile.label,
      target: prepared.bootstrap.target,
    });
    if (
      gitHubRoutingConnectionKey(entry) !==
      gitHubRoutingConnectionKey({ ...entry, profile: Option.some(preparedProfile) })
    ) {
      const permissions = yield* GitHubRoutingPermissions;
      yield* permissions.forget(target.environmentId);
    }
    yield* profiles.put(preparedProfile);
    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: prepared.bootstrap.httpBaseUrl,
      wsBaseUrl: prepared.bootstrap.wsBaseUrl,
      bearerToken: prepared.bearerToken,
      connectionMethod: "ssh",
    });
    return {
      prepared: {
        environmentId: authorized.environmentId,
        label: authorized.label,
        httpBaseUrl: authorized.httpBaseUrl,
        socketUrl: authorized.socketUrl,
        httpAuthorization: authorized.httpAuthorization,
        target,
      },
      ...(authorized.descriptor === undefined ? {} : { descriptor: authorized.descriptor }),
    };
  });
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const primary = yield* makePrimaryBroker();
  const bearer = yield* makeBearerBroker();
  const relay = yield* makeRelayBroker();
  const ssh = yield* makeSshBroker();
  const httpClient = yield* HttpClient.HttpClient;
  const descriptorCache = yield* Ref.make<ReadonlyMap<EnvironmentId, CachedDescriptor>>(new Map());

  const hasFreshCachedDescriptor = (
    cache: ReadonlyMap<EnvironmentId, CachedDescriptor>,
    environmentId: EnvironmentId,
    now: number,
  ): boolean => {
    const cached = cache.get(environmentId);
    return cached !== undefined && cached.validatedAtEpochMs + DESCRIPTOR_CACHE_TTL_MS > now;
  };

  const prepare = Effect.fn("clientRuntime.connection.broker.prepare")(function* (
    entry: ConnectionCatalogEntry,
  ) {
    const target: ConnectionTarget = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    const startedAt = yield* Clock.currentTimeMillis;
    const initialCache = yield* Ref.get(descriptorCache);
    const includeRelayDescriptor = !hasFreshCachedDescriptor(
      initialCache,
      target.environmentId,
      startedAt,
    );
    const { prepared, descriptor: brokerDescriptor } = yield* (() => {
      switch (target._tag) {
        case "PrimaryConnectionTarget":
          return primary(target);
        case "BearerConnectionTarget":
          return bearer({ ...entry, target });
        case "RelayConnectionTarget":
          return relay(target, includeRelayDescriptor);
        case "SshConnectionTarget":
          return ssh({ ...entry, target });
      }
    })();

    const now = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(descriptorCache)).get(target.environmentId);
    const canReuseCachedDescriptor =
      brokerDescriptor === undefined &&
      cached !== undefined &&
      cached.httpBaseUrl === prepared.httpBaseUrl &&
      cached.validatedAtEpochMs + DESCRIPTOR_CACHE_TTL_MS > now;

    const descriptor =
      brokerDescriptor ??
      (canReuseCachedDescriptor
        ? cached.descriptor
        : yield* fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: prepared.httpBaseUrl,
          }).pipe(
            Effect.mapError(mapRemoteEnvironmentError),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ));

    if (descriptor.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) {
      return yield* compatibilityError;
    }

    if (!canReuseCachedDescriptor) {
      yield* Ref.update(descriptorCache, (current) => {
        const next = new Map(current);
        next.set(target.environmentId, {
          httpBaseUrl: prepared.httpBaseUrl,
          descriptor,
          validatedAtEpochMs: now,
        });
        return next;
      });
    }

    return {
      ...prepared,
      socketUrl: appendOrchestrationProtocol(prepared.socketUrl),
      ...(prepared.socketUpgrade === undefined
        ? {}
        : {
            socketUpgrade: {
              ...prepared.socketUpgrade,
              ticketSocketUrl: prepared.socketUpgrade.ticketSocketUrl.pipe(
                Effect.map(appendOrchestrationProtocol),
              ),
            },
          }),
    };
  });

  return ConnectionResolver.of({ prepare });
});

export const layer = Layer.effect(ConnectionResolver, make);
