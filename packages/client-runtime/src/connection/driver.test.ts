import { EnvironmentId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/unstable/http/HttpClient";

import * as ClientCapabilities from "../platform/capabilities.ts";
import type * as RpcSession from "../rpc/session.ts";
import { RpcSessionFactory } from "../rpc/session.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  connectionId: "connection-1",
  label: "Test environment",
});
const PRIMARY_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Primary",
  httpBaseUrl: "http://127.0.0.1:3777",
  wsBaseUrl: "ws://127.0.0.1:3777",
});
const TICKET_URL = "wss://environment.example.test/ws?wsTicket=ticket";
const refused = new ConnectionTransientError({ reason: "transport", detail: "Upgrade failed." });
const noHttp = HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request.")));

/** `open` decides, per socket, whether the server accepts it. */
const makeHarness = Effect.fn("TestConnectionDriver.makeHarness")(function* (input: {
  readonly open: (prepared: PreparedConnection) => Effect.Effect<void, ConnectionAttemptError>;
  readonly ticket?: Effect.Effect<string, ConnectionAttemptError>;
  readonly ready?: Effect.Effect<void, ConnectionAttemptError>;
  readonly closeDelay?: Duration.Input;
  readonly primary?: boolean;
  readonly confirmSignIn?: Effect.Effect<void, ConnectionAttemptError>;
}) {
  const target = input.primary ? PRIMARY_TARGET : TARGET;
  const events: string[] = [];
  const closeDelay = input.closeDelay;
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: "https://environment.example.test",
    socketUrl: "wss://environment.example.test/ws",
    httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
    target,
    ...(input.primary
      ? {}
      : {
          socketUpgrade: {
            bearerToken: "bearer-token",
            ticketSocketUrl: Effect.suspend(() => {
              events.push("ticket");
              return input.ticket ?? Effect.succeed(TICKET_URL);
            }),
          },
        }),
  };
  const layer = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ConnectionResolver.ConnectionResolver,
          ConnectionResolver.ConnectionResolver.of({ prepare: () => Effect.succeed(prepared) }),
        ),
        Layer.succeed(ClientCapabilities.PrimaryEnvironmentAuth, {
          bearerToken: Effect.succeedNone,
          ...(input.confirmSignIn ? { confirmSignIn: input.confirmSignIn } : {}),
        }),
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
  const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
    Effect.provide(layer),
    Effect.provideService(HttpClient.HttpClient, noHttp),
  );
  const connect = Effect.suspend(() => {
    events.length = 0;
    return driver.connect({ target, profile: Option.none(), enabled: true }, () => Effect.void);
  }).pipe(
    Effect.map((lease) => ({ lease, during: [...events] })),
    Effect.scoped,
    Effect.result,
  );
  return { connect, events };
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

describe("ConnectionDriver sign-in check", () => {
  const replaced = new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: "This browser is signing in again.",
  });

  it.effect("closes a primary session when another sign-in starts while it gets ready", () =>
    Effect.gen(function* () {
      let current = true;
      let pairDuringReady = true;
      const { connect, events } = yield* makeHarness({
        primary: true,
        open: () => Effect.void,
        ready: Effect.sync(() => {
          if (pairDuringReady) current = false;
        }),
        confirmSignIn: Effect.suspend(() => (current ? Effect.void : Effect.fail(replaced))),
      });

      expect(yield* connect).toEqual(Result.fail(replaced));
      expect(events).toEqual(["open ticket", "close ticket"]);

      // The server refused the other code, so this sign-in stands again.
      current = true;
      pairDuringReady = false;
      expect(Result.isSuccess(yield* connect)).toBe(true);
    }),
  );

  it.effect("does not hold other connections to the primary's sign-in", () =>
    Effect.gen(function* () {
      const { connect } = yield* makeHarness({
        open: () => Effect.void,
        confirmSignIn: Effect.fail(replaced),
      });
      expect(Result.isSuccess(yield* connect)).toBe(true);
    }),
  );
});
