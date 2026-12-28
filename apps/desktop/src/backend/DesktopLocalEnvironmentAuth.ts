import {
  bootstrapRemoteBearerSession,
  fetchRemoteSessionState,
} from "@cp/client-runtime/authorization";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/unstable/http/HttpClient";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    /** Forgets this token if the server no longer accepts it, so the next one is new. */
    readonly recheckToken: (token: string) => Effect.Effect<void>;
  }
>()("@cp/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const tokenRef = yield* Ref.make(
    Option.none<{ origin: string; credential: string; token: string; expiresAt: number }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const startup = Effect.gen(function* () {
    const instances = yield* pool.list;
    const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
    const config = primary === undefined ? Option.none() : yield* primary.currentConfig;
    const credential = Option.getOrUndefined(config)?.bootstrap.desktopBootstrapToken;
    if (primary === undefined || Option.isNone(config) || !credential) {
      return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
    }
    return { primary, config: config.value, credential };
  });
  const exchange = (httpBaseUrl: string, credential: string) =>
    bootstrapRemoteBearerSession({
      httpBaseUrl,
      credential,
      clientMetadata: { label: "Control Plane Desktop", deviceType: "desktop" },
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

  const recheckToken = (token: string) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const cached = yield* Ref.get(tokenRef);
        if (Option.isNone(cached) || cached.value.token !== token) return;
        const state = yield* fetchRemoteSessionState({
          httpBaseUrl: cached.value.origin,
          bearerToken: token,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient), Effect.option);
        // Without an answer nothing is known about it.
        if (Option.isSome(state) && !state.value.authenticated) {
          yield* Ref.set(tokenRef, Option.none());
        }
      }),
    );

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const { primary, config, credential } = yield* startup;
        const cached = yield* Ref.get(tokenRef);
        const now = yield* Clock.currentTimeMillis;
        if (
          Option.isSome(cached) &&
          cached.value.origin === config.httpBaseUrl.origin &&
          cached.value.credential === credential &&
          cached.value.expiresAt > now
        )
          return cached.value.token;
        let used = credential;
        const session = yield* exchange(config.httpBaseUrl.href, credential).pipe(
          // The credential of the start is too old. One new one, asked for once.
          Effect.catchTag("EnvironmentAuthInvalidError", (refused) =>
            Effect.gen(function* () {
              if (!(yield* primary.renewCredential ?? Effect.succeed(false))) return yield* refused;
              used = (yield* startup).credential;
              return yield* exchange(config.httpBaseUrl.href, used);
            }),
          ),
          Effect.mapError(
            (cause) =>
              new DesktopLocalEnvironmentAuthSessionBootstrapError({
                cause,
              }),
          ),
        );
        yield* Ref.set(
          tokenRef,
          Option.some({
            origin: config.httpBaseUrl.origin,
            credential: used,
            token: session.access_token,
            expiresAt: now + session.expires_in * 1000,
          }),
        );
        return session.access_token;
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken, recheckToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
