import { EnvironmentId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { PrimaryEnvironmentAuth } from "../platform/capabilities.ts";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import { RpcSessionFactory } from "../rpc/session.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, type PreparedConnection } from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  connectionId: "connection-1",
  label: "Test environment",
});
const ENTRY = { target: TARGET, profile: Option.none(), enabled: true };
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://prepared.example.test",
  socketUrl: "wss://prepared.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};

const makeAskServer = Effect.fnUntraced(function* (respond: () => Response) {
  const requests: Array<{ readonly url: string; readonly authorization: string | null }> = [];
  const layer = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ConnectionResolver.ConnectionResolver)({}),
        Layer.mock(RpcSessionFactory)({}),
        Layer.succeed(PrimaryEnvironmentAuth, { bearerToken: Effect.succeedNone }),
        remoteHttpClientLayer((input, init) => {
          const request = new Request(input, init);
          requests.push({ url: request.url, authorization: request.headers.get("authorization") });
          return Promise.resolve(respond());
        }),
      ),
    ),
  );
  const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
  return { askServer: driver.askServer!, requests };
});

describe("ConnectionDriver.askServer", () => {
  it.effect("asks without the sign-in, at the address of the connection", () =>
    Effect.gen(function* () {
      const { askServer, requests } = yield* makeAskServer(() =>
        Response.json({
          environmentId: TARGET.environmentId,
          label: "Mini",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      );
      yield* askServer(ENTRY, PREPARED);
      expect(requests).toEqual([
        { url: "https://prepared.example.test/.well-known/t3/environment", authorization: null },
      ]);
    }),
  );

  it.effect("does not take a proxy's error page for an answer", () =>
    Effect.gen(function* () {
      const { askServer } = yield* makeAskServer(
        () => new Response("Bad gateway", { status: 502 }),
      );
      const exit = yield* Effect.exit(askServer(ENTRY, PREPARED));
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect("never asks for an environment that runs inside the app", () =>
    Effect.gen(function* () {
      const { askServer, requests } = yield* makeAskServer(() => Response.json({})).pipe(
        Effect.provideService(ConnectionDriver.ConnectionDriverOverride, {
          connect: () => Option.some(Effect.never),
        }),
      );
      const question = yield* Effect.forkChild(askServer(ENTRY, PREPARED));
      yield* TestClock.adjust("1 minute");
      expect(question.pollUnsafe()).toBeUndefined();
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
