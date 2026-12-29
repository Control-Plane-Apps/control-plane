import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
} from "@cp/contracts";
import { RelayClientTracer } from "@cp/shared/relayTracing";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ConnectionDriver from "./driver.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  SshConnectionProfile,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as HttpClient from "effect/unstable/http/HttpClient";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  GitHubRoutingPermissions,
  gitHubRoutingConnectionKey,
  makeGitHubRoutingPermissions,
} from "./githubRoutingPermissions.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
};
const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "development",
  hostname: "development.example.test",
  username: "developer",
  port: 22,
};

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

function collectingTracer(spans: Array<string>): Tracer.Tracer {
  return Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push(span.name);
      };
      return span;
    },
  });
}

const makeDependencies = Effect.fn("TestConnectionResolver.makeDependencies")((options?: {
  readonly profiles?: ReadonlyArray<ConnectionProfile>;
  readonly profileStore?: ConnectionProfileStore.ConnectionProfileStore["Service"];
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly authorizeBearer?: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeBearer"];
  readonly authorizeDpop?: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeDpop"];
  readonly primaryBearerToken?: string;
  readonly primaryHasSession?: Effect.Effect<boolean>;
  readonly primaryConfirmSignIn?: Effect.Effect<void, ConnectionTransientError>;
  readonly prepareSsh?: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"];
  readonly descriptorProtocolVersion?: number | null | undefined;
  readonly onDescriptorFetch?: (url: string) => void;
}) => {
  const profiles = new Map(
    (options?.profiles ?? []).map((profile) => [profile.connectionId, profile]),
  );
  const credentials = new Map(options?.credentials ?? []);

  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(profiles.get(connectionId))),
    put: (profile) => Effect.sync(() => void profiles.set(profile.connectionId, profile)),
    remove: (connectionId) => Effect.sync(() => void profiles.delete(connectionId)),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(credentials.get(connectionId))),
    put: (connectionId, credential) =>
      Effect.sync(() => void credentials.set(connectionId, credential)),
    remove: (connectionId) => Effect.sync(() => void credentials.delete(connectionId)),
  });
  const remote = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer:
      options?.authorizeBearer ??
      ((input) =>
        Effect.succeed({
          environmentId: input.expectedEnvironmentId,
          label: "Authorized bearer environment",
          httpBaseUrl: input.httpBaseUrl,
          socketUrl: "wss://authorized.example.test/ws?wsTicket=bearer",
          httpAuthorization: {
            _tag: "Bearer" as const,
            token: input.bearerToken,
          },
        })),
    authorizeDpop:
      options?.authorizeDpop ??
      ((input) =>
        Effect.succeed({
          environmentId: input.expectedEnvironmentId,
          label: "Authorized relay environment",
          httpBaseUrl: ENDPOINT.httpBaseUrl,
          socketUrl: "wss://authorized.example.test/ws?wsTicket=dpop",
          httpAuthorization: {
            _tag: "Dpop" as const,
            accessToken: "dpop-access-token",
            expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          },
        })),
    authorizeDpopHttp: () => Effect.die("unused"),
  });
  const ssh = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die("unused"),
    prepare:
      options?.prepareSsh ??
      (() =>
        Effect.succeed({
          bootstrap: {
            target: SSH_TARGET,
            httpBaseUrl: "http://127.0.0.1:4010",
            wsBaseUrl: "ws://127.0.0.1:4010",
            pairingToken: null,
          },
          bearerToken: "ssh-bearer",
        })),
    disconnect: () => Effect.void,
  });

  const dependencies = Layer.mergeAll(
    remoteHttpClientLayer(((input) => {
      options?.onDescriptorFetch?.(String(input));
      return Promise.resolve(
        Response.json({
          environmentId: ENVIRONMENT_ID,
          label: "Compatible environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          ...(options?.descriptorProtocolVersion === undefined
            ? { orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION }
            : options.descriptorProtocolVersion === null
              ? {}
              : { orchestrationProtocolVersion: options.descriptorProtocolVersion }),
          capabilities: { repositoryIdentity: true },
        }),
      );
    }) satisfies typeof fetch),
    Layer.succeed(
      ConnectionProfileStore.ConnectionProfileStore,
      options?.profileStore ?? profileStore,
    ),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
    Layer.succeed(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeed(Option.fromNullishOr(options?.primaryBearerToken)),
        ...(options?.primaryHasSession ? { hasSession: options.primaryHasSession } : {}),
        ...(options?.primaryConfirmSignIn ? { confirmSignIn: options.primaryConfirmSignIn } : {}),
      }),
    ),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
        scopes: [],
      }),
    ),
    Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, remote),
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, ssh),
  );

  return Effect.succeed(ConnectionResolver.layer.pipe(Layer.provide(dependencies)));
});

describe("ConnectionResolver", () => {
  it.effect("blocks an incompatible host during discovery before opening orchestration RPC", () =>
    Effect.gen(function* () {
      const brokerLayer = yield* makeDependencies({
        descriptorProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      const error = yield* Effect.flip(broker.prepare(catalogEntry(target)));

      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error.message).toContain("This client is not supported");
    }),
  );

  it.effect("prepares a primary environment without remote capabilities", () =>
    Effect.gen(function* () {
      const brokerLayer = yield* makeDependencies();
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      expect(yield* broker.prepare(catalogEntry(target))).toEqual({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        socketUrl:
          "ws://127.0.0.1:3777/ws?clientSurface=web&clientDeviceType=desktop&connectionMethod=direct&orchestrationProtocol=1",
        httpAuthorization: null,
        target,
      });
    }),
  );

  it.effect("authorizes a desktop primary environment with its platform bearer token", () =>
    Effect.gen(function* () {
      const bearerInputs = yield* Ref.make<ReadonlyArray<{ token: string; method: string }>>([]);
      const brokerLayer = yield* makeDependencies({
        primaryBearerToken: "desktop-bearer",
        authorizeBearer: (input) =>
          Ref.update(bearerInputs, (values) => [
            ...values,
            { token: input.bearerToken, method: input.connectionMethod },
          ]).pipe(
            Effect.as({
              environmentId: input.expectedEnvironmentId,
              label: "Primary",
              httpBaseUrl: input.httpBaseUrl,
              socketUrl: "ws://127.0.0.1:3777/ws?wsTicket=desktop",
              httpAuthorization: {
                _tag: "Bearer" as const,
                token: input.bearerToken,
              },
            }),
          ),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      expect(yield* broker.prepare(catalogEntry(target))).toMatchObject({
        socketUrl: "ws://127.0.0.1:3777/ws?wsTicket=desktop&orchestrationProtocol=1",
        httpAuthorization: { _tag: "Bearer", token: "desktop-bearer" },
        target,
      });
      expect(yield* Ref.get(bearerInputs)).toEqual([{ token: "desktop-bearer", method: "direct" }]);
    }),
  );

  it.effect("uses the registered bearer profile without re-reading the profile store", () =>
    Effect.gen(function* () {
      const bearerInputs = yield* Ref.make<ReadonlyArray<{ token: string; method: string }>>([]);
      const target = new BearerConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Saved",
        connectionId: "saved-1",
      });
      const profile = new BearerConnectionProfile({
        connectionId: "saved-1",
        environmentId: ENVIRONMENT_ID,
        label: "Saved",
        httpBaseUrl: ENDPOINT.httpBaseUrl,
        wsBaseUrl: ENDPOINT.wsBaseUrl,
      });
      const brokerLayer = yield* makeDependencies({
        credentials: [["saved-1", new BearerConnectionCredential({ token: "secret-bearer" })]],
        authorizeBearer: (input) =>
          Ref.update(bearerInputs, (values) => [
            ...values,
            { token: input.bearerToken, method: input.connectionMethod },
          ]).pipe(
            Effect.as({
              environmentId: input.expectedEnvironmentId,
              label: "Saved",
              httpBaseUrl: input.httpBaseUrl,
              socketUrl: "wss://environment.example.test/ws?wsTicket=ticket",
              httpAuthorization: {
                _tag: "Bearer" as const,
                token: input.bearerToken,
              },
            }),
          ),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      expect(
        (yield* broker.prepare(catalogEntry(target, Option.some(profile)))).socketUrl,
      ).toContain("wsTicket=ticket");
      expect(yield* Ref.get(bearerInputs)).toEqual([{ token: "secret-bearer", method: "direct" }]);
    }),
  );

  for (const [name, connectionId, reason, expected] of [
    ["a paired device", `bearer:${ENVIRONMENT_ID}`, "authentication", "sign-in-ended"],
    ["a desktop-local backend", "local:wsl", "authentication", "authentication"],
    ["missing permission", `bearer:${ENVIRONMENT_ID}`, "permission", "permission"],
  ] as const) {
    it.effect(`reports a refused bearer token as ${expected} for ${name}`, () =>
      Effect.gen(function* () {
        const brokerLayer = yield* makeDependencies({
          credentials: [[connectionId, new BearerConnectionCredential({ token: "old" })]],
          authorizeBearer: () =>
            Effect.fail(new ConnectionBlockedError({ reason, detail: "Refused", traceId: "t-1" })),
        });
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(brokerLayer),
        );
        const error = yield* Effect.flip(
          broker.prepare(
            catalogEntry(
              new BearerConnectionTarget({
                environmentId: ENVIRONMENT_ID,
                label: "Mini",
                connectionId,
              }),
              Option.some(
                new BearerConnectionProfile({
                  connectionId,
                  environmentId: ENVIRONMENT_ID,
                  label: "Mini",
                  ...ENDPOINT,
                }),
              ),
            ),
          ),
        );
        expect(error).toMatchObject({ reason: expected, traceId: "t-1" });
      }),
    );
  }

  it.effect("checks the browser's sign-in only when reconnecting to the primary", () =>
    Effect.gen(function* () {
      const signedIn = yield* Ref.make(true);
      const checks = yield* Ref.make(0);
      const brokerLayer = yield* makeDependencies({
        primaryHasSession: Ref.update(checks, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(signedIn)),
        ),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const entry = catalogEntry(
        new PrimaryConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Primary",
          httpBaseUrl: "http://127.0.0.1:3777",
          wsBaseUrl: "ws://127.0.0.1:3777",
        }),
      );

      yield* broker.prepare(entry);
      expect(yield* Ref.get(checks)).toBe(0);
      yield* broker.prepare(entry);
      expect(yield* Ref.get(checks)).toBe(1);
      yield* Ref.set(signedIn, false);
      expect(yield* Effect.flip(broker.prepare(entry))).toMatchObject({ reason: "sign-in-ended" });
    }),
  );

  // signInFallback.test.ts covers the same cases through the real driver and authorization.
  for (const [error, expected] of [
    [
      new ConnectionBlockedError({ reason: "authentication", detail: "Refused", traceId: "t-1" }),
      "sign-in-ended",
    ],
    [new ConnectionTransientError({ reason: "timeout", detail: "Timed out" }), "timeout"],
    [new ConnectionTransientError({ reason: "network", detail: "No answer" }), "network"],
    [
      new ConnectionTransientError({ reason: "remote-unavailable", detail: "Answered 503" }),
      "remote-unavailable",
    ],
  ] as const) {
    it.effect(
      `reports ${expected} when the ticket after a failed upgrade ends in ${error.reason}`,
      () =>
        Effect.gen(function* () {
          const connectionId = `bearer:${ENVIRONMENT_ID}`;
          const brokerLayer = yield* makeDependencies({
            credentials: [[connectionId, new BearerConnectionCredential({ token: "old" })]],
            authorizeBearer: (input) =>
              Effect.succeed({
                environmentId: input.expectedEnvironmentId,
                label: "Mini",
                httpBaseUrl: input.httpBaseUrl,
                socketUrl: "wss://environment.example.test/ws",
                httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
                socketUpgrade: {
                  bearerToken: input.bearerToken,
                  ticketSocketUrl: Effect.fail(error),
                },
              }),
          });
          const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
            Effect.provide(brokerLayer),
          );
          const prepared = yield* broker.prepare(
            catalogEntry(
              new BearerConnectionTarget({
                environmentId: ENVIRONMENT_ID,
                label: "Mini",
                connectionId,
              }),
              Option.some(
                new BearerConnectionProfile({
                  connectionId,
                  environmentId: ENVIRONMENT_ID,
                  label: "Mini",
                  ...ENDPOINT,
                }),
              ),
            ),
          );
          expect(yield* Effect.flip(prepared.socketUpgrade!.ticketSocketUrl)).toMatchObject({
            reason: expected,
          });
        }),
    );
  }

  it.effect("passes the bearer upgrade on with the protocol on both socket addresses", () =>
    Effect.gen(function* () {
      const target = new BearerConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        connectionId: "bearer-upgrade",
        label: "Remote",
      });
      const profile = new BearerConnectionProfile({
        connectionId: target.connectionId,
        environmentId: ENVIRONMENT_ID,
        label: target.label,
        ...ENDPOINT,
      });
      const brokerLayer = yield* makeDependencies({
        credentials: [
          [target.connectionId, new BearerConnectionCredential({ token: "bearer-token" })],
        ],
        authorizeBearer: (input) => {
          expect(input.allowSocketUpgrade).toBe(true);
          return Effect.succeed({
            environmentId: input.expectedEnvironmentId,
            label: target.label,
            httpBaseUrl: input.httpBaseUrl,
            socketUrl: "wss://environment.example.test/ws",
            httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
            socketUpgrade: {
              bearerToken: input.bearerToken,
              ticketSocketUrl: Effect.succeed("wss://environment.example.test/ws?wsTicket=t"),
            },
          });
        },
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const prepared = yield* broker.prepare(catalogEntry(target, Option.some(profile)));
      const protocol = `orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`;
      expect(prepared.socketUrl).toBe(`wss://environment.example.test/ws?${protocol}`);
      expect(yield* prepared.socketUpgrade!.ticketSocketUrl).toBe(
        `wss://environment.example.test/ws?wsTicket=t&${protocol}`,
      );
    }),
  );

  const primaryEntry = catalogEntry(
    new PrimaryConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Primary",
      httpBaseUrl: "http://127.0.0.1:3777",
      wsBaseUrl: "ws://127.0.0.1:3777",
    }),
  );
  const signInReplaced = new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: "This browser is signing in again.",
  });

  /** Connects for real up to the socket, which is only counted. */
  const makeCountingDriver = Effect.fn("TestConnectionResolver.makeCountingDriver")(function* (
    resolverLayer: Layer.Layer<ConnectionResolver.ConnectionResolver>,
  ) {
    let sockets = 0;
    const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
      Effect.provide(
        ConnectionDriver.layer.pipe(
          Layer.provide(resolverLayer),
          // The driver's own check is left out, so these tests prove the resolver's.
          Layer.provide(
            Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
              bearerToken: Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request."))),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              RpcSession.RpcSessionFactory,
              RpcSession.RpcSessionFactory.of({
                connect: () =>
                  Effect.sync(() => {
                    sockets += 1;
                    return { ready: Effect.void } as unknown as RpcSession.RpcSession;
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    return {
      connect: driver.connect(primaryEntry, () => Effect.void).pipe(Effect.scoped),
      sockets: () => sockets,
    };
  });

  it.effect("opens no socket when another sign-in starts during the session check", () =>
    Effect.gen(function* () {
      let current = true;
      let replaceDuringCheck = false;
      const { connect, sockets } = yield* makeCountingDriver(
        yield* makeDependencies({
          primaryHasSession: Effect.sync(() => {
            if (replaceDuringCheck) current = false;
            return true;
          }),
          primaryConfirmSignIn: Effect.suspend(() =>
            current ? Effect.void : Effect.fail(signInReplaced),
          ),
        }),
      );

      yield* connect;
      yield* connect;
      expect(sockets()).toBe(2);

      replaceDuringCheck = true;
      expect(yield* Effect.flip(connect)).toBe(signInReplaced);
      expect(sockets()).toBe(2);
    }),
  );

  it.effect("opens no socket when another sign-in starts during the descriptor request", () =>
    Effect.gen(function* () {
      let current = true;
      const { connect, sockets } = yield* makeCountingDriver(
        yield* makeDependencies({
          onDescriptorFetch: () => {
            current = false;
          },
          primaryConfirmSignIn: Effect.suspend(() =>
            current ? Effect.void : Effect.fail(signInReplaced),
          ),
        }),
      );

      expect(yield* Effect.flip(connect)).toBe(signInReplaced);
      expect(sockets()).toBe(0);
    }),
  );

  it.effect("does not hold other connections to the primary's sign-in", () =>
    Effect.gen(function* () {
      const brokerLayer = yield* makeDependencies({
        credentials: [["saved-1", new BearerConnectionCredential({ token: "secret-bearer" })]],
        primaryConfirmSignIn: Effect.fail(signInReplaced),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const identity = { environmentId: ENVIRONMENT_ID, label: "Saved", connectionId: "saved-1" };

      yield* broker.prepare(
        catalogEntry(new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Cloud" })),
      );
      yield* broker.prepare(
        catalogEntry(
          new BearerConnectionTarget(identity),
          Option.some(new BearerConnectionProfile({ ...identity, ...ENDPOINT })),
        ),
      );
      yield* broker.prepare(
        catalogEntry(
          new SshConnectionTarget(identity),
          Option.some(new SshConnectionProfile({ ...identity, target: SSH_TARGET })),
        ),
      );
    }),
  );

  it.effect("prepares relay connections with the authorized endpoint and credentials", () =>
    Effect.gen(function* () {
      const target = new RelayConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Cloud",
      });
      const brokerLayer = yield* makeDependencies();
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      expect(yield* broker.prepare(catalogEntry(target))).toEqual({
        environmentId: ENVIRONMENT_ID,
        label: "Authorized relay environment",
        httpBaseUrl: ENDPOINT.httpBaseUrl,
        socketUrl: `wss://authorized.example.test/ws?wsTicket=dpop&orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`,
        httpAuthorization: {
          _tag: "Dpop",
          accessToken: "dpop-access-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        },
        target,
      });
    }),
  );

  it.effect("exports the complete relay authorization flow through the product tracer", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const target = new RelayConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Cloud",
      });
      const brokerLayer = yield* makeDependencies({
        authorizeDpop: (input) =>
          Effect.succeed({
            environmentId: input.expectedEnvironmentId,
            label: "Cloud",
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            socketUrl: "wss://environment.example.test/ws?wsTicket=dpop",
            httpAuthorization: {
              _tag: "Dpop" as const,
              accessToken: "dpop-access-token",
              expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
            },
          }).pipe(Effect.withSpan("test.remote.authorizeDpop")),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      yield* broker
        .prepare(catalogEntry(target))
        .pipe(
          Effect.provideService(RelayClientTracer, Option.some(collectingTracer(productSpans))),
          Effect.withTracer(collectingTracer(userSpans)),
        );

      expect(productSpans).toContain("clientRuntime.connection.broker.relay");
      expect(productSpans).toContain("test.remote.authorizeDpop");
      expect(userSpans).toContain("clientRuntime.connection.broker.prepare");
      expect(userSpans).not.toContain("test.remote.authorizeDpop");
    }),
  );

  it.effect("delegates SSH launch to the platform gateway before remote authorization", () =>
    Effect.gen(function* () {
      const preparedTargets = yield* Ref.make<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);
      const connectionMethods = yield* Ref.make<ReadonlyArray<string>>([]);
      const target = new SshConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        connectionId: "ssh-1",
      });
      const profile = new SshConnectionProfile({
        connectionId: "ssh-1",
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        target: SSH_TARGET,
      });
      const brokerLayer = yield* makeDependencies({
        prepareSsh: (input) =>
          Ref.update(preparedTargets, (values) => [...values, input.target]).pipe(
            Effect.as({
              bootstrap: {
                target: input.target,
                httpBaseUrl: "http://127.0.0.1:4010",
                wsBaseUrl: "ws://127.0.0.1:4010",
                pairingToken: null,
              },
              bearerToken: "ssh-bearer",
            }),
          ),
        authorizeBearer: (input) =>
          Ref.update(connectionMethods, (methods) => [...methods, input.connectionMethod]).pipe(
            Effect.as({
              environmentId: input.expectedEnvironmentId,
              label: "SSH",
              httpBaseUrl: input.httpBaseUrl,
              socketUrl: "wss://environment.example.test/ws?wsTicket=bearer",
              httpAuthorization: {
                _tag: "Bearer" as const,
                token: input.bearerToken,
              },
            }),
          ),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      expect(
        (yield* broker.prepare(catalogEntry(target, Option.some(profile)))).socketUrl,
      ).toContain("wsTicket=bearer");
      expect(yield* Ref.get(preparedTargets)).toEqual([SSH_TARGET]);
      expect(yield* Ref.get(connectionMethods)).toEqual(["ssh"]);
    }),
  );

  for (const scenario of ["unchanged", "changed", "revocation-failed"] as const) {
    it.effect(`handles ${scenario} SSH routing consent before saving or authorizing`, () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const target = new SshConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          connectionId: "ssh-1",
        });
        const profile = new SshConnectionProfile({
          connectionId: target.connectionId,
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          target: SSH_TARGET,
        });
        const entry = catalogEntry(target, Option.some(profile));
        const preparedTarget =
          scenario === "unchanged"
            ? SSH_TARGET
            : { ...SSH_TARGET, hostname: "replacement.example.test" };
        const failure = new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "Could not persist routing consent.",
        });
        const permissions = yield* makeGitHubRoutingPermissions({
          read: Effect.succeed([
            {
              environmentId: ENVIRONMENT_ID,
              connectionKey: gitHubRoutingConnectionKey(entry)!,
              permission: "read-write",
            },
          ]),
          write: () =>
            Effect.sync(() => {
              calls.push("revoke");
            }).pipe(
              Effect.andThen(scenario === "revocation-failed" ? Effect.fail(failure) : Effect.void),
            ),
        });
        let savedProfile: ConnectionProfile = profile;
        const brokerLayer = yield* makeDependencies({
          profileStore: {
            get: () => Effect.sync(() => Option.some(savedProfile)),
            put: (value) =>
              Effect.sync(() => {
                calls.push("profile");
                savedProfile = value;
              }),
            remove: () => Effect.die("unused"),
          },
          prepareSsh: () =>
            Effect.succeed({
              bootstrap: {
                target: preparedTarget,
                httpBaseUrl: "http://127.0.0.1:4010",
                wsBaseUrl: "ws://127.0.0.1:4010",
                pairingToken: null,
              },
              bearerToken: "ssh-bearer",
            }),
          authorizeBearer: (input) =>
            Effect.sync(() => {
              calls.push("authorize");
              return {
                environmentId: input.expectedEnvironmentId,
                label: "SSH",
                httpBaseUrl: input.httpBaseUrl,
                socketUrl: "ws://127.0.0.1:4010/ws?wsTicket=ssh",
                httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
              };
            }),
        });
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(brokerLayer),
        );
        const prepare = broker
          .prepare(entry)
          .pipe(Effect.provideService(GitHubRoutingPermissions, permissions));
        if (scenario === "revocation-failed") {
          expect(yield* Effect.flip(prepare)).toBe(failure);
          expect(savedProfile).toBe(profile);
          expect(calls).toEqual(["revoke"]);
        } else {
          expect((yield* prepare).socketUrl).toContain("wsTicket=ssh");
          expect(savedProfile).toMatchObject({ target: preparedTarget });
          expect(calls).toEqual(
            scenario === "unchanged"
              ? ["profile", "authorize"]
              : ["revoke", "profile", "authorize"],
          );
        }
        expect(yield* permissions.get(entry)).toBe(scenario === "changed" ? "off" : "read-write");
      }),
    );
  }

  it.effect("preserves relay authorization failure classification and trace details", () =>
    Effect.gen(function* () {
      const target = new RelayConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Cloud",
      });
      const authorizationError = new ConnectionTransientError({
        reason: "timeout",
        detail: "Relay environment connection timed out.",
        traceId: "relay-trace",
      });
      const brokerLayer = yield* makeDependencies({
        authorizeDpop: () => Effect.fail(authorizationError),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));
      const error = yield* Effect.flip(broker.prepare(catalogEntry(target)));

      expect(error).toBe(authorizationError);
    }),
  );

  it.effect("reuses a broker-supplied descriptor without fetching metadata a second time", () =>
    Effect.gen(function* () {
      const descriptorFetches: Array<string> = [];
      const includeDescriptorFlags: Array<boolean | undefined> = [];
      const target = new RelayConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Cloud",
      });
      const brokerLayer = yield* makeDependencies({
        onDescriptorFetch: (url) => descriptorFetches.push(url),
        authorizeDpop: (input) => {
          includeDescriptorFlags.push(input.includeDescriptor);
          return Effect.succeed({
            environmentId: input.expectedEnvironmentId,
            label: "Authorized relay environment",
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            socketUrl: "wss://authorized.example.test/ws?wsTicket=dpop",
            httpAuthorization: {
              _tag: "Dpop" as const,
              accessToken: "dpop-access-token",
              expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
            },
            ...(input.includeDescriptor
              ? {
                  descriptor: {
                    environmentId: ENVIRONMENT_ID,
                    label: "Authorized relay environment",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.0.0-test",
                    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                    capabilities: { repositoryIdentity: true },
                  },
                }
              : {}),
          });
        },
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      const first = yield* broker.prepare(catalogEntry(target));
      expect(first).not.toHaveProperty("descriptor");
      expect(descriptorFetches).toEqual([]);
      expect(includeDescriptorFlags).toEqual([true]);

      // Within the 5-minute TTL, subsequent prepares skip descriptor fetching completely.
      yield* TestClock.adjust("4 minutes");
      yield* broker.prepare(catalogEntry(target));
      expect(descriptorFetches).toEqual([]);
      expect(includeDescriptorFlags).toEqual([true, undefined]);

      // After the 5-minute TTL expires, the resolver requests a fresh descriptor again.
      yield* TestClock.adjust("2 minutes");
      yield* broker.prepare(catalogEntry(target));
      expect(descriptorFetches).toEqual([]);
      expect(includeDescriptorFlags).toEqual([true, undefined, true]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "re-fetches the descriptor when the endpoint httpBaseUrl changes within the cache TTL",
    () =>
      Effect.gen(function* () {
        const descriptorFetches: Array<string> = [];
        let httpBaseUrl = ENDPOINT.httpBaseUrl;
        const target = new RelayConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Cloud",
        });
        const brokerLayer = yield* makeDependencies({
          onDescriptorFetch: (url) => descriptorFetches.push(url),
          authorizeDpop: (input) =>
            Effect.succeed({
              environmentId: input.expectedEnvironmentId,
              label: "Authorized relay environment",
              httpBaseUrl,
              socketUrl: "wss://authorized.example.test/ws?wsTicket=dpop",
              httpAuthorization: {
                _tag: "Dpop" as const,
                accessToken: "dpop-access-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              },
            }),
        });
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(brokerLayer),
        );

        yield* broker.prepare(catalogEntry(target));
        expect(descriptorFetches).toEqual([
          "https://environment.example.test/.well-known/t3/environment",
        ]);

        httpBaseUrl = "https://rotated-environment.example.test";
        yield* broker.prepare(catalogEntry(target));
        expect(descriptorFetches).toEqual([
          "https://environment.example.test/.well-known/t3/environment",
          "https://rotated-environment.example.test/.well-known/t3/environment",
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not cache an incompatible descriptor across retries", () =>
    Effect.gen(function* () {
      const descriptorFetches: Array<string> = [];
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });
      const brokerLayer = yield* makeDependencies({
        descriptorProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
        onDescriptorFetch: (url) => descriptorFetches.push(url),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(brokerLayer));

      expect(yield* Effect.flip(broker.prepare(catalogEntry(target)))).toMatchObject({
        reason: "unsupported",
      });
      expect(yield* Effect.flip(broker.prepare(catalogEntry(target)))).toMatchObject({
        reason: "unsupported",
      });
      expect(descriptorFetches).toHaveLength(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
