import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import { RpcSessionFactory } from "../rpc/session.ts";
import { BearerConnectionCredential, BearerConnectionProfile } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  type ConnectionAttemptError,
  ConnectionTransientError,
  pairedConnectionId,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as ConnectionResolver from "./resolver.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
};
const refused = new ConnectionTransientError({ reason: "transport", detail: "Upgrade failed." });
const silent = new ConnectionTransientError({ reason: "timeout", detail: "No answer." });

const ticketIssued = () =>
  Promise.resolve(Response.json({ ticket: "ticket-1", expiresAt: "2026-06-06T01:00:00.000Z" }));
const signInRejected = () =>
  Promise.resolve(
    Response.json(
      {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      },
      { status: 401 },
    ),
  );

/** One connect through the real driver, resolver and authorization. Only the network is fake. */
const connect = Effect.fn("TestSignInFallback.connect")(function* (input: {
  readonly header: Effect.Effect<void, ConnectionAttemptError>;
  readonly ticket: () => Promise<Response>;
  readonly connectionId?: string;
}) {
  const opened: string[] = [];
  let ticketRequests = 0;
  const connectionId = input.connectionId ?? pairedConnectionId(ENVIRONMENT_ID);
  const http = remoteHttpClientLayer(((request) => {
    if (new URL(String(request)).pathname === "/api/auth/websocket-ticket") {
      ticketRequests += 1;
      return input.ticket();
    }
    return Promise.resolve(
      Response.json({
        environmentId: ENVIRONMENT_ID,
        label: "Mini",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true },
      }),
    );
  }) satisfies typeof fetch);
  const services = Layer.mergeAll(
    http,
    Layer.mock(ManagedRelay.ManagedRelayDpopSigner)({}),
    Layer.mock(ManagedRelay.ManagedRelayClient)({ relayUrl: "https://relay.example.test" }),
    Layer.mock(ClientCapabilities.CloudSession)({}),
    Layer.mock(ClientCapabilities.RelayDeviceIdentity)({}),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
    Layer.mock(TokenStore.RemoteDpopAccessTokenStore)({}),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({}),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({
      get: () => Effect.succeedSome(new BearerConnectionCredential({ token: "bearer" })),
    }),
    Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
      bearerToken: Effect.succeedNone,
    }),
    Layer.succeed(ClientCapabilities.ClientPresentation, {
      metadata: { label: "Phone", deviceType: "mobile", surface: "mobile" },
      scopes: [],
    }),
    Layer.succeed(RemoteEnvironmentAuthorization.SocketUpgradeHeaders, true),
    Layer.succeed(
      RpcSessionFactory,
      RpcSessionFactory.of({
        connect: (connection) =>
          Effect.sync(() => {
            const kind = connection.socketUpgrade === undefined ? "ticket" : "header";
            opened.push(kind);
            return {
              opened: kind === "header" ? input.header : Effect.void,
              ready: Effect.void,
            } as unknown as RpcSession.RpcSession;
          }),
      }),
    ),
  );
  const layer = ConnectionDriver.layer.pipe(
    Layer.provide(ConnectionResolver.layer),
    Layer.provide(RemoteEnvironmentAuthorization.layer),
    Layer.provide(services),
  );
  const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
  const result = yield* driver
    .connect(
      {
        target: new BearerConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Mini",
          connectionId,
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: ENVIRONMENT_ID,
            label: "Mini",
            ...ENDPOINT,
          }),
        ),
        enabled: true,
      },
      () => Effect.void,
    )
    .pipe(Effect.scoped, Effect.result);
  return { result, opened, ticketRequests };
});

describe("a paired device whose header upgrade fails", () => {
  it.effect("shows an ended sign-in when the ticket request is refused too", () =>
    Effect.gen(function* () {
      const { result, opened } = yield* connect({
        header: Effect.fail(refused),
        ticket: signInRejected,
      });
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConnectionBlockedError", reason: "sign-in-ended", traceId: "trace-1" },
      });
      expect(opened).toEqual(["header"]);
    }),
  );

  it.effect("connects when the ticket request is accepted", () =>
    Effect.gen(function* () {
      const { result, opened } = yield* connect({
        header: Effect.fail(refused),
        ticket: ticketIssued,
      });
      expect(result._tag).toBe("Success");
      expect(opened).toEqual(["header", "ticket"]);
    }),
  );

  it.effect("keeps the ordinary reason for a connection that was not paired", () =>
    Effect.gen(function* () {
      const { result } = yield* connect({
        header: Effect.fail(refused),
        ticket: signInRejected,
        connectionId: "local:wsl",
      });
      expect(result).toMatchObject({ failure: { reason: "authentication" } });
    }),
  );

  it.effect("does not ask for a ticket or end the sign-in when the upgrade gets no answer", () =>
    Effect.gen(function* () {
      const { result, ticketRequests } = yield* connect({
        header: Effect.fail(silent),
        ticket: signInRejected,
      });
      expect(result).toMatchObject({
        failure: { _tag: "ConnectionTransientError", reason: "timeout" },
      });
      expect(ticketRequests).toBe(0);
    }),
  );

  for (const [name, ticket, reason] of [
    ["cannot be reached", () => Promise.reject(new TypeError("Failed to fetch")), "network"],
    ["never answers", () => new Promise<Response>(() => {}), "timeout"],
    [
      "answers with a declared 500",
      () =>
        Promise.resolve(
          Response.json(
            {
              _tag: "EnvironmentInternalError",
              code: "internal_error",
              reason: "internal_error",
              traceId: "trace-2",
            },
            { status: 500 },
          ),
        ),
      "remote-unavailable",
    ],
    [
      "answers with a bare 503",
      () => Promise.resolve(new Response("starting", { status: 503 })),
      "remote-unavailable",
    ],
  ] as const) {
    it.effect(`keeps retrying when the ticket request ${name}`, () =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(connect({ header: Effect.fail(refused), ticket }));
        yield* TestClock.adjust("1 minute");
        const { result, ticketRequests } = yield* Fiber.join(fiber);
        expect(result).toMatchObject({ failure: { _tag: "ConnectionTransientError", reason } });
        expect(ticketRequests).toBeGreaterThan(0);
      }),
    );
  }
});
