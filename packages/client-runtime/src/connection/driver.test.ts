import { EnvironmentId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import { remoteHttpClientLayer } from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import { RpcSessionFactory } from "../rpc/session.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  connectionId: "connection-1",
  label: "Test environment",
});
const ENTRY = { target: TARGET, profile: Option.none(), enabled: true };
const TICKET_URL = "wss://environment.example.test/ws?wsTicket=ticket";
const refused = new ConnectionTransientError({ reason: "transport", detail: "Upgrade failed." });

/** `open` decides, per socket, whether the server accepts it. */
const makeHarness = Effect.fn("TestConnectionDriver.makeHarness")(function* (input: {
  readonly open: (prepared: PreparedConnection) => Effect.Effect<void, ConnectionAttemptError>;
  readonly ticket?: Effect.Effect<string, ConnectionAttemptError>;
  readonly ready?: Effect.Effect<void, ConnectionAttemptError>;
  readonly closeDelay?: Duration.Input;
  readonly fetch?: typeof fetch;
}) {
  const events: string[] = [];
  const closeDelay = input.closeDelay;
  const prepared: PreparedConnection = {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: "https://environment.example.test",
    socketUrl: "wss://environment.example.test/ws",
    httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
    target: TARGET,
    socketUpgrade: {
      bearerToken: "bearer-token",
      ticketSocketUrl: Effect.suspend(() => {
        events.push("ticket");
        return input.ticket ?? Effect.succeed(TICKET_URL);
      }),
    },
  };
  const layer = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        remoteHttpClientLayer(
          input.fetch ?? (() => Promise.reject(new Error("Unexpected HTTP request."))),
        ),
        Layer.succeed(
          ConnectionResolver.ConnectionResolver,
          ConnectionResolver.ConnectionResolver.of({ prepare: () => Effect.succeed(prepared) }),
        ),
        Layer.succeed(
          RpcSessionFactory,
          RpcSessionFactory.of({
            connect: (connection) => {
              const kind = connection.socketUpgrade === undefined ? "ticket" : "header";
              return Effect.acquireRelease(
                Effect.sync(() => {
                  events.push(`open ${kind}`);
                  return {
                    opened: input.open(connection),
                    ready: input.ready ?? Effect.void,
                  } as RpcSession.RpcSession;
                }),
                () =>
                  // A failed session takes a while to close.
                  (kind === "header" && closeDelay !== undefined
                    ? Effect.sleep(closeDelay)
                    : Effect.void
                  ).pipe(Effect.andThen(Effect.sync(() => void events.push(`close ${kind}`)))),
              );
            },
          }),
        ),
      ),
    ),
  );
  const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
  const connect = Effect.suspend(() => {
    events.length = 0;
    return driver.connect(ENTRY, () => Effect.void);
  }).pipe(
    Effect.map((lease) => ({ lease, during: [...events] })),
    Effect.scoped,
    Effect.result,
  );
  return { connect, events, askServer: driver.askServer!, prepared };
});

const refuseHeader = (prepared: PreparedConnection) =>
  prepared.socketUpgrade === undefined ? Effect.void : Effect.fail(refused);

describe("ConnectionDriver bearer upgrade", () => {
  it.effect("connects with the header and never asks for a ticket", () =>
    Effect.gen(function* () {
      const { connect } = yield* makeHarness({ open: () => Effect.void });
      const result = Result.getOrThrow(yield* connect);
      expect(result.during).toEqual(["open header"]);
    }),
  );

  it.effect("connects once with a ticket without waiting for the refused session to close", () =>
    Effect.gen(function* () {
      const { connect, events } = yield* makeHarness({
        open: refuseHeader,
        closeDelay: "1 second",
      });
      const fiber = yield* Effect.forkChild(connect);
      yield* TestClock.adjust("1 second");
      const result = Result.getOrThrow(yield* Fiber.join(fiber));
      expect(result.during).toEqual(["open header", "ticket", "open ticket"]);
      expect(events).toContain("close header");
      expect(result.lease.prepared.socketUrl).toBe(TICKET_URL);
      expect(result.lease.prepared.socketUpgrade).toBeUndefined();
    }),
  );

  it.effect("reports the ticket request's reason when the sign-in is rejected", () =>
    Effect.gen(function* () {
      const rejected = new ConnectionBlockedError({
        reason: "authentication",
        detail: "The environment credential is invalid.",
      });
      const { connect, events } = yield* makeHarness({
        open: refuseHeader,
        ticket: Effect.fail(rejected),
      });
      expect(yield* connect).toEqual(Result.fail(rejected));
      expect(events.filter((event) => !event.startsWith("close"))).toEqual([
        "open header",
        "ticket",
      ]);
    }),
  );

  it.effect("fails the attempt after one fallback instead of looping", () =>
    Effect.gen(function* () {
      const { connect, events } = yield* makeHarness({ open: () => Effect.fail(refused) });
      expect(yield* connect).toEqual(Result.fail(refused));
      expect(events.filter((event) => event.startsWith("open"))).toEqual([
        "open header",
        "open ticket",
      ]);
    }),
  );

  it.effect("does not fall back when an accepted connection fails later", () =>
    Effect.gen(function* () {
      const { connect, events } = yield* makeHarness({
        open: () => Effect.void,
        ready: Effect.fail(refused),
      });
      expect(yield* connect).toEqual(Result.fail(refused));
      expect(events).toEqual(["open header", "close header"]);
    }),
  );

  it.effect("goes straight to tickets after two upgrades in a row were dropped", () =>
    Effect.gen(function* () {
      const { connect } = yield* makeHarness({ open: refuseHeader });
      yield* connect;
      yield* connect;
      const third = Result.getOrThrow(yield* connect);
      expect(third.during).toEqual(["ticket", "open ticket"]);
    }),
  );

  it.effect("keeps using the header after isolated failures", () =>
    Effect.gen(function* () {
      let accept = false;
      const { connect } = yield* makeHarness({
        open: (prepared) => (accept ? Effect.void : refuseHeader(prepared)),
      });
      for (const next of [false, true, false, true]) {
        accept = next;
        const result = Result.getOrThrow(yield* connect);
        expect(result.during[0]).toBe("open header");
      }
    }),
  );

  it.effect("does not add a ticket attempt after a silent upgrade, and uses one next time", () =>
    Effect.gen(function* () {
      const silent = new ConnectionTransientError({ reason: "timeout", detail: "No answer." });
      const { connect, events } = yield* makeHarness({
        open: (prepared) =>
          prepared.socketUpgrade === undefined ? Effect.void : Effect.fail(silent),
      });
      expect(yield* connect).toEqual(Result.fail(silent));
      expect(events).toEqual(["open header", "close header"]);
      expect(Result.getOrThrow(yield* connect).during).toEqual(["ticket", "open ticket"]);
    }),
  );

  it.effect("does not count failures while the server is unreachable", () =>
    Effect.gen(function* () {
      let online = false;
      const { connect } = yield* makeHarness({
        open: () => (online ? Effect.void : Effect.fail(refused)),
      });
      yield* connect;
      yield* connect;
      yield* connect;
      online = true;
      expect(Result.getOrThrow(yield* connect).during).toEqual(["open header"]);
    }),
  );
});

describe("ConnectionDriver.askServer", () => {
  const profile = new BearerConnectionProfile({
    environmentId: TARGET.environmentId,
    connectionId: TARGET.connectionId,
    label: TARGET.label,
    httpBaseUrl: "https://saved.example.test",
    wsBaseUrl: "wss://saved.example.test",
  });

  it.effect("asks without the sign-in, at the saved address until setup resolved one", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly authorization: string | null }> = [];
      const { askServer, prepared } = yield* makeHarness({
        open: () => Effect.void,
        fetch: (input, init) => {
          const request = new Request(input, init);
          requests.push({ url: request.url, authorization: request.headers.get("authorization") });
          return Promise.resolve(
            Response.json({
              environmentId: TARGET.environmentId,
              label: "Mini",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          );
        },
      });
      yield* askServer({ ...ENTRY, profile: Option.some(profile) }, Option.none());
      yield* askServer({ ...ENTRY, profile: Option.some(profile) }, Option.some(prepared));
      expect(requests).toEqual([
        { url: "https://saved.example.test/.well-known/t3/environment", authorization: null },
        { url: "https://environment.example.test/.well-known/t3/environment", authorization: null },
      ]);
    }),
  );

  it.effect("does not take a proxy's error page for an answer", () =>
    Effect.gen(function* () {
      const { askServer, prepared } = yield* makeHarness({
        open: () => Effect.void,
        fetch: () => Promise.resolve(new Response("Bad gateway", { status: 502 })),
      });
      const exit = yield* Effect.exit(askServer(ENTRY, Option.some(prepared)));
      expect(exit._tag).toBe("Failure");
    }),
  );
});
