import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@cp/contracts";
import { resolveRemotePairingTarget } from "@cp/shared/remote";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/unstable/http/HttpClient";

import { bootstrapRemoteBearerSession } from "../authorization/remote.ts";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import {
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  SshConnectionTarget,
  type ConnectionAttemptError,
  pairedConnectionId,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";

export interface PairingConnectionInput {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  /** Called before each retry while the environment is starting up or overloaded. */
  readonly onWaiting?: (progress: PairingWaitProgress) => void;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
}

export type BearerConnectionUpdateInput = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
} & ({ readonly httpBaseUrl: string } | { readonly renameConnectionId: string });

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
  }
>()("@cp/client-runtime/connection/onboarding/ConnectionOnboarding") {}

const resolvePairingTarget = Effect.fn("clientRuntime.connection.onboarding.resolvePairingTarget")(
  function* (input: PairingConnectionInput) {
    return yield* Effect.try({
      try: () => resolveRemotePairingTarget(input),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: cause instanceof Error ? cause.message : "The pairing details are invalid.",
        }),
    });
  },
);

/**
 * Pairing waits for a server that is starting or briefly overloaded: a hosted
 * environment can take ~15s to cold start, longer than one descriptor
 * request's timeout. Timeouts and 502/503/504 retry within one overall
 * budget, honoring Retry-After; anything else fails at once.
 */
export const PAIRING_WAKE_BUDGET_MS = 45_000;
const PAIRING_RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
const PAIRING_TIMEOUT_RETRY_DELAY_MS = 1_000;
const PAIRING_UNAVAILABLE_RETRY_DELAY_MS = 5_000;
const PAIRING_MAX_RETRY_AFTER_MS = 12_000;
const PAIRING_DESCRIPTOR_TIMEOUT_MS = 10_000;
/** A retry needs at least this long left to be worth sending. */
const PAIRING_MIN_ATTEMPT_MS = 2_000;

export type PairingWaitReason = "timeout" | "unavailable";

export interface PairingWaitProgress {
  readonly reason: PairingWaitReason;
  /** Time since the first descriptor request. */
  readonly elapsedMs: number;
}

export function pairingRetryDelayMs(
  error: unknown,
  remainingMs: number,
): { readonly delayMs: number; readonly reason: PairingWaitReason } | null {
  let retry: { readonly delayMs: number; readonly reason: PairingWaitReason } | null = null;
  if (error instanceof RemoteEnvironmentAuthTimeoutError) {
    retry = { delayMs: PAIRING_TIMEOUT_RETRY_DELAY_MS, reason: "timeout" };
  } else if (
    error instanceof RemoteEnvironmentAuthUndeclaredStatusError &&
    PAIRING_RETRY_STATUSES.has(error.status)
  ) {
    retry = {
      delayMs: Math.min(
        error.retryAfterMs ?? PAIRING_UNAVAILABLE_RETRY_DELAY_MS,
        PAIRING_MAX_RETRY_AFTER_MS,
      ),
      reason: "unavailable",
    };
  }
  if (retry === null || remainingMs - retry.delayMs < PAIRING_MIN_ATTEMPT_MS) return null;
  return retry;
}

const fetchPairingDescriptor = Effect.fn("clientRuntime.connection.onboarding.fetchDescriptor")(
  function* (
    httpBaseUrl: string,
    onWaiting: ((progress: PairingWaitProgress) => void) | undefined,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const attempt = (): ReturnType<typeof fetchRemoteEnvironmentDescriptor> =>
      Effect.gen(function* () {
        const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
        const timeoutMs = Math.min(PAIRING_DESCRIPTOR_TIMEOUT_MS, PAIRING_WAKE_BUDGET_MS - elapsed);
        return yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl, timeoutMs }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
              const retry = pairingRetryDelayMs(error, PAIRING_WAKE_BUDGET_MS - elapsedMs);
              if (retry === null) return yield* Effect.fail(error);
              yield* Effect.sync(() => onWaiting?.({ reason: retry.reason, elapsedMs }));
              yield* Effect.sleep(Duration.millis(retry.delayMs));
              return yield* attempt();
            }),
          ),
        );
      });
    return yield* attempt();
  },
);

export const preparePairingRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairingRegistration",
)(function* (input: PairingConnectionInput) {
  const target = yield* resolvePairingTarget(input);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchPairingDescriptor(target.httpBaseUrl, input.onWaiting).pipe(
    Effect.mapError(mapRemoteEnvironmentError),
  );
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  if (compatibilityError !== null) return yield* compatibilityError;
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    scopes: presentation.scopes,
    clientMetadata: presentation.metadata,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  const connectionId = pairedConnectionId(descriptor.environmentId);

  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({
      token: access.access_token,
    }),
  });
});

const registerPairingConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerPairingConnection",
)(function* (input: PairingConnectionInput) {
  const registration = yield* preparePairingRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.register(registration);
  return registration.target.environmentId;
});

const isBearerCredential = Schema.is(BearerConnectionCredential);
const isBearerProfile = Schema.is(BearerConnectionProfile);

const updateBearerConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateBearerConnection",
)(function* (input: BearerConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const entry = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const credential =
    entry?.target._tag === "BearerConnectionTarget"
      ? yield* credentials.get(entry.target.connectionId)
      : Option.none();
  const registration = yield* prepareBearerConnectionUpdate({
    input,
    entry: Option.fromUndefinedOr(entry),
    credential,
  });
  yield* registry.register(registration, "renameConnectionId" in input ? entry : undefined);
});

export const prepareBearerConnectionUpdate = Effect.fn(
  "clientRuntime.connection.onboarding.prepareBearerConnectionUpdate",
)(function* (options: {
  readonly input: BearerConnectionUpdateInput;
  readonly entry: Option.Option<ConnectionCatalogEntry>;
  readonly credential: Option.Option<ConnectionCredential>;
}) {
  const entry = Option.getOrNull(options.entry);
  if (
    entry === undefined ||
    entry === null ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Only saved bearer environments can be edited.",
    });
  }

  const credential = options.credential;
  if (Option.isNone(credential) || !isBearerCredential(credential.value)) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: "The saved bearer credential is unavailable.",
    });
  }

  const label = options.input.label.trim();
  if (label === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Environment label cannot be empty.",
    });
  }
  const input = options.input;
  if ("renameConnectionId" in input) {
    const profile = entry.profile.value;
    if (
      entry.target.connectionId !== input.renameConnectionId ||
      profile.connectionId !== input.renameConnectionId ||
      profile.environmentId !== input.environmentId ||
      entry.target.environmentId !== input.environmentId
    ) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: "The saved environment changed. Reopen Rename and try again.",
      });
    }
    // A label edit must preserve even custom paths and independent socket endpoints.
    return new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ ...entry.target, label }),
      profile: new BearerConnectionProfile({ ...profile, label }),
      credential: credential.value,
    });
  }
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(input.httpBaseUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: cause instanceof Error ? cause.message : "The environment URL is invalid.",
      }),
  });
  const connectionId = entry.target.connectionId;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.input.environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: options.input.environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    }),
    credential: credential.value,
  });
});

export const prepareSshRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareSshRegistration",
)(function* (input: SshConnectionInput) {
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const provisioned = yield* gateway.provision(input.target);
  const connectionId = `ssh:${provisioned.environmentId}`;
  const label = input.label?.trim() || provisioned.label || provisioned.bootstrap.target.alias;

  return new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: provisioned.environmentId,
      label,
      connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId,
      environmentId: provisioned.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
  });
});

const registerSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerSshConnection",
)(function* (input: SshConnectionInput) {
  const registration = yield* prepareSshRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.register(registration);
  return registration.target.environmentId;
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  // Pairing contacts the other environment before the registry hears of it.
  const released = registry.released ?? Effect.void;

  return ConnectionOnboarding.of({
    registerPairing: (input) =>
      released.pipe(
        Effect.andThen(registerPairingConnection(input)),
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    registerSsh: (input) =>
      released.pipe(
        Effect.andThen(registerSshConnection(input)),
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.SshEnvironmentGateway, ssh),
      ),
    updateBearer: (input) =>
      released.pipe(
        Effect.andThen(updateBearerConnection(input)),
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
      ),
  });
});

export const layer = Layer.effect(ConnectionOnboarding, make);
