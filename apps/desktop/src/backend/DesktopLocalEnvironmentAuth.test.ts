import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@cp/contracts";

import { getLocalEnvironmentBearerToken } from "../ipc/methods/window.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const config = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    t3Home: "/tmp/cp",
    host: "127.0.0.1",
    desktopBootstrapToken: "desktop-bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
};

describe("DesktopLocalEnvironmentAuth", () => {
  /** A server that takes one startup credential, and the app's backend that may renew it. */
  const setup = (canRenew: boolean) => {
    const server = { credential: "desktop-bootstrap-token", accepted: "", issued: 0, exchanges: 0 };
    const attached: { current: typeof config | undefined } = { current: config };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const answer = async (request: Request) => {
      if (request.url.endsWith("/api/auth/session")) {
        const authenticated = request.headers.get("authorization") === `Bearer ${server.accepted}`;
        return json({
          authenticated,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: ["desktop-bootstrap"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "made-up",
          },
        });
      }
      server.exchanges += 1;
      const given = new URLSearchParams(await request.text()).get("subject_token");
      if (given !== server.credential) {
        return json(
          {
            _tag: "EnvironmentAuthInvalidError",
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "made-up",
          },
          401,
        );
      }
      server.accepted = `made-up-session-${(server.issued += 1)}`;
      return json({
        access_token: server.accepted,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "orchestration:read",
      });
    };
    const httpClientLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        HttpClientRequest.toWeb(request).pipe(
          Effect.orDie,
          Effect.flatMap((web) => Effect.promise(() => answer(web))),
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        ),
      ),
    );
    const renewCredential = Effect.sync(() => {
      server.credential = "made-up-renewed";
      attached.current = {
        ...config,
        bootstrap: { ...config.bootstrap, desktopBootstrapToken: server.credential },
      };
      return true;
    });
    const poolLayer = Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
      list: Effect.succeed([
        {
          id: PRIMARY_LOCAL_ENVIRONMENT_ID,
          label: Effect.succeed("made-up"),
          currentConfig: Effect.sync(() => Option.fromUndefinedOr(attached.current)),
          ...(canRenew ? { renewCredential } : {}),
        },
      ]),
    } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);
    const layer = DesktopLocalEnvironmentAuth.layer.pipe(
      Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer)),
    );
    return { server, attached, layer };
  };

  it.effect("keeps a good session while the server's status is not known", () => {
    const { server, attached, layer } = setup(false);
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      attached.current = undefined;
      const error = yield* Effect.flip(auth.getBearerToken);
      assert.strictEqual(error._tag, "DesktopLocalEnvironmentAuthBackendNotConfiguredError");
      attached.current = config;
      const first = yield* auth.getBearerToken;
      attached.current = undefined;
      assert.strictEqual(yield* auth.getBearerToken, first);
      yield* auth.recheckToken(first);
      assert.strictEqual(yield* auth.getBearerToken, first);

      // Revoked meanwhile: dropped, and replaced once the status is back.
      server.accepted = "";
      yield* auth.recheckToken(first);
      yield* Effect.flip(auth.getBearerToken);
      attached.current = config;
      assert.strictEqual(yield* auth.getBearerToken, "made-up-session-2");
      assert.strictEqual(server.exchanges, 2);

      attached.current = undefined;
      yield* TestClock.adjust("1 hour");
      yield* Effect.flip(auth.getBearerToken);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the session through a new startup credential, never for another server", () => {
    const { server, attached, layer } = setup(false);
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const first = yield* auth.getBearerToken;
      server.credential = "made-up-reattached";
      const bootstrap = { ...config.bootstrap, desktopBootstrapToken: server.credential };
      attached.current = { ...config, bootstrap };
      assert.strictEqual(yield* auth.getBearerToken, first);
      assert.strictEqual(server.exchanges, 1);
      attached.current = { ...config, bootstrap, httpBaseUrl: new URL("http://127.0.0.1:4773") };
      assert.strictEqual(yield* auth.getBearerToken, "made-up-session-2");
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves no trace when it has the session already", () => {
    const { layer } = setup(false);
    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      yield* auth.getBearerToken;
      assert.include(spans, "desktop.localEnvironmentAuth.startSession");
      spans.length = 0;
      yield* auth.getBearerToken;
      yield* getLocalEnvironmentBearerToken.handler(undefined);
      assert.deepStrictEqual(spans, []);
      assert.strictEqual(getLocalEnvironmentBearerToken.trace, false);
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  });

  it.effect("replaces a session only once the server no longer takes it", () => {
    const { server, layer } = setup(false);
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const first = yield* auth.getBearerToken;
      yield* auth.recheckToken(first);
      assert.strictEqual(yield* auth.getBearerToken, first);
      server.accepted = "";
      yield* auth.recheckToken("another");
      assert.strictEqual(yield* auth.getBearerToken, first);
      yield* auth.recheckToken(first);
      assert.strictEqual(yield* auth.getBearerToken, "made-up-session-2");
    }).pipe(Effect.provide(layer));
  });

  it.effect("gets one new session for everyone who asks at the same time", () => {
    const { server, layer } = setup(false);
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const ask = Effect.all(
        Array.from({ length: 20 }, () => auth.getBearerToken),
        {
          concurrency: "unbounded",
        },
      );
      assert.deepStrictEqual([...new Set(yield* ask)], ["made-up-session-1"]);
      server.accepted = "";
      yield* auth.recheckToken("made-up-session-1");
      assert.deepStrictEqual([...new Set(yield* ask)], ["made-up-session-2"]);
      assert.strictEqual(server.exchanges, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for a new startup credential when the first one is too old", () => {
    const { server, layer } = setup(true);
    server.credential = "gone";
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const token = yield* auth.getBearerToken;
      assert.strictEqual(token, "made-up-session-1");
      assert.strictEqual(yield* auth.getBearerToken, token);
      assert.strictEqual(server.exchanges, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tries an old startup credential once when there is no new one", () => {
    const { server, layer } = setup(false);
    server.credential = "gone";
    return Effect.gen(function* () {
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
      const error = yield* Effect.flip(auth.getBearerToken);
      assert.strictEqual(error._tag, "DesktopLocalEnvironmentAuthSessionBootstrapError");
      assert.strictEqual(server.exchanges, 1);
    }).pipe(Effect.provide(layer));
  });
});
