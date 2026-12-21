import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";

import { remoteHttpClientLayer } from "../rpc/http.ts";
import { ClientPresentation, SshEnvironmentGateway } from "../platform/capabilities.ts";
import { BearerConnectionCredential, BearerConnectionProfile } from "./catalog.ts";
import { BearerConnectionTarget } from "./model.ts";
import {
  prepareBearerConnectionUpdate,
  preparePairingRegistration,
  prepareSshRegistration,
} from "./onboarding.ts";

const CLIENT_PRESENTATION_LAYER = Layer.succeed(
  ClientPresentation,
  ClientPresentation.of({
    metadata: {
      label: "Control Plane Test",
      deviceType: "desktop",
      os: "Test OS",
    },
    scopes: AuthStandardClientScopes,
  }),
);

function pairingHttpLayer(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  options?: {
    readonly failDescriptor?: boolean;
    readonly protocolVersion?: number;
    /** Served in order before the normal descriptor, one per request. */
    readonly descriptorFailures?: Array<Response | Promise<Response>>;
  },
) {
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });

    if (url.endsWith("/.well-known/t3/environment")) {
      if (options?.failDescriptor === true) {
        return Promise.resolve(
          Response.json({ message: "descriptor unavailable" }, { status: 500 }),
        );
      }
      const failure = options?.descriptorFailures?.shift();
      if (failure !== undefined)
        return failure instanceof Promise ? failure : Promise.resolve(failure);
      return Promise.resolve(
        Response.json({
          environmentId: "environment-paired",
          label: "Paired environment",
          platform: {
            os: "linux",
            arch: "x64",
          },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: options?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: {
            repositoryIdentity: true,
          },
        }),
      );
    }

    if (url.endsWith("/oauth/token")) {
      return Promise.resolve(
        Response.json({
          access_token: "bearer-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: AuthStandardClientScopes.join(" "),
        }),
      );
    }

    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;

  return remoteHttpClientLayer(fetchFn);
}

describe("connection onboarding", () => {
  it.effect("prepares a persisted bearer registration from pairing details", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(Effect.provide(Layer.mergeAll(CLIENT_PRESENTATION_LAYER, pairingHttpLayer(calls))));

      expect(registration).toMatchObject({
        _tag: "BearerConnectionRegistration",
        target: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired",
        },
        profile: {
          environmentId: "environment-paired",
          label: "Paired environment",
          connectionId: "bearer:environment-paired",
          httpBaseUrl: "https://remote.example.test/",
          wsBaseUrl: "wss://remote.example.test/",
        },
        credential: {
          token: "bearer-token",
        },
      });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
        "https://remote.example.test/oauth/token",
      ]);

      const tokenRequest = calls.find((call) => call.url.endsWith("/oauth/token"));
      const tokenBody =
        tokenRequest?.init.body instanceof Uint8Array
          ? new TextDecoder().decode(tokenRequest.init.body)
          : String(tokenRequest?.init.body);
      const tokenParams = new URLSearchParams(tokenBody);
      expect(tokenParams.get("subject_token")).toBe("pairing-token");
      expect(tokenParams.get("scope")).toBe(AuthStandardClientScopes.join(" "));
      expect(tokenParams.get("client_label")).toBe("Control Plane Test");
    }),
  );

  it.effect("rejects an incompatible server without consuming the pairing credential", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CLIENT_PRESENTATION_LAYER,
            pairingHttpLayer(calls, { protocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 }),
          ),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("does not consume a pairing credential when descriptor discovery fails", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];

      yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CLIENT_PRESENTATION_LAYER,
            pairingHttpLayer(calls, { failDescriptor: true }),
          ),
        ),
        Effect.flip,
      );

      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
      ]);
    }),
  );

  it.effect("rejects invalid pairing details before making a request", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const error = yield* preparePairingRegistration({
        host: "",
        pairingCode: "",
      }).pipe(
        Effect.provide(Layer.mergeAll(CLIENT_PRESENTATION_LAYER, pairingHttpLayer(calls))),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "configuration",
        message: "Enter a backend URL.",
      });
      expect(calls).toEqual([]);
    }),
  );

  it.effect("rejects blank renames, replaced targets and unavailable credentials", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("saved");
      const identity = { environmentId, connectionId: "saved-link", label: "Existing" };
      const entry = Option.some({
        target: new BearerConnectionTarget(identity),
        profile: Option.some(
          new BearerConnectionProfile({
            ...identity,
            httpBaseUrl: "https://example.test/",
            wsBaseUrl: "wss://example.test/",
          }),
        ),
        enabled: true,
      });
      const input = { environmentId, renameConnectionId: identity.connectionId, label: "Studio" };
      const credential = Option.some(new BearerConnectionCredential({ token: "saved-token" }));
      for (const invalid of [
        { ...input, label: "  " },
        { ...input, renameConnectionId: "old" },
      ]) {
        const error = yield* Effect.flip(
          prepareBearerConnectionUpdate({ entry, credential, input: invalid }),
        );
        expect(error.reason).toBe("configuration");
      }
      const missing = yield* Effect.flip(
        prepareBearerConnectionUpdate({ entry, credential: Option.none(), input }),
      );
      expect(missing.reason).toBe("authentication");
    }),
  );

  it.effect("updates bearer metadata while preserving the credential and identity", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-paired");
      const registration = yield* prepareBearerConnectionUpdate({
        input: {
          environmentId,
          label: "  Renamed environment  ",
          httpBaseUrl: "http://100.65.180.100:3773/path",
        },
        entry: Option.some({
          target: new BearerConnectionTarget({
            environmentId,
            label: "Old label",
            connectionId: "bearer:environment-paired",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:environment-paired",
              environmentId,
              label: "Old label",
              httpBaseUrl: "http://old.example.test/",
              wsBaseUrl: "ws://old.example.test/",
            }),
          ),
          enabled: true,
        }),
        credential: Option.some(new BearerConnectionCredential({ token: "bearer-token" })),
      });

      expect(registration).toMatchObject({
        target: {
          environmentId,
          label: "Renamed environment",
          connectionId: "bearer:environment-paired",
        },
        profile: {
          environmentId,
          label: "Renamed environment",
          httpBaseUrl: "http://100.65.180.100:3773/",
          wsBaseUrl: "ws://100.65.180.100:3773/",
        },
        credential: { token: "bearer-token" },
      });
    }),
  );

  it.effect("prepares an SSH registration from the provisioned platform environment", () =>
    Effect.gen(function* () {
      const target = {
        alias: "devbox",
        hostname: "devbox.example.test",
        username: "developer",
        port: 22,
      };
      const registration = yield* prepareSshRegistration({
        target,
      }).pipe(
        Effect.provideService(
          SshEnvironmentGateway,
          SshEnvironmentGateway.of({
            provision: () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("environment-ssh"),
                label: "Remote development box",
                bootstrap: {
                  target,
                  httpBaseUrl: "http://127.0.0.1:3201",
                  wsBaseUrl: "ws://127.0.0.1:3201",
                  pairingToken: "pairing-token",
                },
                bearerToken: "bearer-token",
              }),
            prepare: () => Effect.die("unused"),
            disconnect: () => Effect.die("unused"),
          }),
        ),
      );

      expect(registration).toMatchObject({
        _tag: "SshConnectionRegistration",
        target: {
          environmentId: "environment-ssh",
          label: "Remote development box",
          connectionId: "ssh:environment-ssh",
        },
        profile: {
          environmentId: "environment-ssh",
          label: "Remote development box",
          connectionId: "ssh:environment-ssh",
          target,
        },
      });
    }),
  );

  const unavailable = (headers?: Record<string, string>) =>
    Response.json(
      { message: "Review environment unavailable" },
      { status: 503, ...(headers === undefined ? {} : { headers }) },
    );
  // Never settles, so the request runs into its timeout.
  const hanging = () => new Promise<Response>(() => {});

  const pair = (
    calls: Array<{ readonly url: string; readonly init: RequestInit }>,
    descriptorFailures: Array<Response | Promise<Response>>,
    waits: Array<{ readonly reason: string; readonly elapsedMs: number }> = [],
  ) =>
    preparePairingRegistration({
      host: "remote.example.test",
      pairingCode: "pairing-token",
      onWaiting: (progress) => waits.push(progress),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(CLIENT_PRESENTATION_LAYER, pairingHttpLayer(calls, { descriptorFailures })),
      ),
    );

  it.effect("retries a 503 descriptor and then pairs", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const waits: Array<{ readonly reason: string; readonly elapsedMs: number }> = [];
      const fiber = yield* pair(calls, [unavailable()], waits).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const registration = yield* Fiber.join(fiber);

      expect(registration.target.environmentId).toBe("environment-paired");
      expect(waits).toEqual([{ reason: "unavailable", elapsedMs: 0 }]);
      expect(calls.map((call) => call.url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
        "https://remote.example.test/.well-known/t3/environment",
        "https://remote.example.test/oauth/token",
      ]);
    }),
  );

  it.effect("honors Retry-After when retrying", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const fiber = yield* pair(calls, [unavailable({ "Retry-After": "2" })]).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      const registration = yield* Fiber.join(fiber);
      expect(registration.target.environmentId).toBe("environment-paired");
    }),
  );

  it.effect("waits out a cold start that outlasts one request timeout", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const waits: Array<{ readonly reason: string; readonly elapsedMs: number }> = [];
      const fiber = yield* pair(calls, [hanging()], waits).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* TestClock.adjust("1 second");
      const registration = yield* Fiber.join(fiber);

      expect(registration.target.environmentId).toBe("environment-paired");
      expect(waits).toEqual([{ reason: "timeout", elapsedMs: 10_000 }]);
    }),
  );

  it.effect("gives up once the wake budget is spent", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const failures = Array.from({ length: 20 }, () => unavailable());
      const fiber = yield* pair(calls, failures).pipe(Effect.flip, Effect.forkChild);
      for (let step = 0; step < 12; step += 1) yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(fiber);

      expect(error).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "remote-unavailable",
      });
      // One request every 5s until less than a retry's worth of the 45s budget is left.
      expect(calls).toHaveLength(9);
    }),
  );

  it.effect("classifies a 4xx descriptor as a wrong endpoint without retrying", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const waits: Array<{ readonly reason: string; readonly elapsedMs: number }> = [];
      const error = yield* pair(
        calls,
        [Response.json({ message: "Not found" }, { status: 404 })],
        waits,
      ).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "endpoint-unavailable",
      });
      expect(calls).toHaveLength(1);
      expect(waits).toEqual([]);
    }),
  );
});
