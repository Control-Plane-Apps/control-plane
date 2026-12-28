import type { ExecutionEnvironmentDescriptor } from "@cp/contracts";
import { EnvironmentId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { NOT_SENT, PeerError, REACH_REFUSED } from "../agentMachines/AgentMachineClient.ts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { make as makeReach } from "./Reach.ts";
import { epochMs, withSendDeadline } from "../agentMachines/patientShell.ts";
import { makeReachReceipts } from "./reachReceipts.ts";
import { reachInputHash, wasSent } from "./reachSent.ts";
import type { OverviewResult, ReachRequest } from "./reachProtocol.ts";

let next: () => Effect.Effect<unknown, PeerError> = () => Effect.succeed({ ok: true, result: 1 });
const deadlines: Array<number | undefined> = [];
const bodies: Array<{ requestId: string; op?: string; caller?: unknown; input?: unknown }> = [];
let status: "connected" | "offline" = "offline";
let descriptorReads = 0;

const TestLayer = Layer.mergeAll(
  Layer.mock(AgentMachines)({
    linked: Effect.succeed([{ id: "env-mini", label: "Mac mini" }]),
    reach: (_id, body, options) =>
      Effect.suspend(() => {
        deadlines.push(options?.timeout && Duration.toMillis(options.timeout));
        bodies.push(body as { requestId: string });
        return next();
      }),
    healthOf: () => Effect.sync(() => ({ status, detail: null, lastSeenAt: "10:42" })),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("env-macbook")),
    getDescriptor: Effect.sync(() => {
      descriptorReads += 1;
      return {
        environmentId: EnvironmentId.make("env-macbook"),
        label: "MacBook",
      } as ExecutionEnvironmentDescriptor;
    }),
  }),
).pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-reach-client-" })),
  Layer.provideMerge(NodeServices.layer),
);

const machine = { id: "env-mini", label: "Mac mini" };
const caller = { threadId: "t", threadTitle: "Assistant" };

const failure = (error: PeerError) =>
  Effect.gen(function* () {
    next = () => Effect.fail(error);
    const reach = yield* makeReach;
    return yield* reach.call(machine, "describe", {}, caller, Schema.Number).pipe(Effect.flip);
  }).pipe(Effect.provide(TestLayer));

describe("Reach.call", () => {
  it.effect("names this machine without rebuilding its descriptor for every call", () =>
    Effect.gen(function* () {
      next = () => Effect.succeed({ ok: true, result: 1 });
      const reach = yield* makeReach;
      descriptorReads = 0;
      bodies.length = 0;
      yield* reach.call(machine, "describe", {}, caller, Schema.Number);
      yield* reach.call(machine, "describe", {}, caller, Schema.Number);
      expect(yield* reach.self).toEqual({ environmentId: "env-macbook", label: "MacBook" });
      const sender = { environmentId: "env-macbook", label: "MacBook", ...caller };
      expect(bodies.map((body) => body.caller)).toEqual([sender, sender]);
      expect(descriptorReads).toBe(0);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("allows nested work delivery without extending reads or explicit deadlines", () =>
    Effect.gen(function* () {
      next = () => Effect.succeed({ ok: true, result: 1 });
      const reach = yield* makeReach;
      deadlines.length = 0;
      const input = { action: "message" };
      yield* reach.call(machine, "thread.send", {}, caller, Schema.Number);
      yield* reach.call(machine, "agent.peerRelay", { original: { input } }, caller, Schema.Number);
      yield* reach.call(machine, "agent.movedPeers", input, caller, Schema.Number);
      yield* reach.call(machine, "agent.peers", { action: "read" }, caller, Schema.Number);
      yield* reach.call(machine, "agent.peers", input, caller, Schema.Number, {
        timeout: Duration.seconds(2),
      });
      expect(deadlines).toEqual([16000, 20000, 25000, undefined, 2000]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("says offline only when the machine could not be reached", () =>
    Effect.gen(function* () {
      const error = yield* failure(
        new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT }),
      );
      expect(error).toMatchObject({ kind: "offline", unsent: true });
      expect(error.detail).toContain("Mac mini is offline, last seen 10:42");
    }),
  );

  const message = { action: "message", message: "Check the total" };
  const answer = {
    action: "answer",
    answerTo: "question-1",
    question: "What is the total?",
    message: "42",
  };
  const lost = (kind: "timeout" | "unreachable" = "timeout") =>
    Effect.fail(new PeerError({ kind, detail: "socket hang up" }));
  const answered = (response: unknown) => Effect.succeed(response);
  const done = { ok: true, result: { state: "done", response: { ok: true, result: 1 } } };
  const state = (value: string) => ({ ok: true, result: { state: value } });
  /** Answers each request in turn, and the last one from then on. Up when the first call starts. */
  const script = (...answers: Array<Effect.Effect<unknown, PeerError>>) => {
    bodies.length = 0;
    status = "connected";
    next = () => (answers.length > 1 ? answers.shift()! : answers[0]!);
  };
  /** Runs the clock until the call is over. */
  const overTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect);
      const clock = yield* Effect.forkChild(
        TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
      );
      return yield* Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(clock)));
    });
  const sentOps = () => bodies.map((body) => body.op);
  const oneId = () =>
    new Set(bodies.filter((body) => body.op !== "outcome").map((body) => body.requestId)).size;

  for (const [name, answers, ops] of [
    ["is looked up when its answer is lost", [lost(), answered(done)], ["agent.peers", "outcome"]],
    [
      "is sent again when the machine never saw it",
      [lost("unreachable"), answered(state("unknown")), answered({ ok: true, result: 1 })],
      ["agent.peers", "outcome", "agent.peers"],
    ],
    [
      "is not sent again while it still runs",
      [lost(), answered(state("running")), lost(), answered(done)],
      ["agent.peers", "outcome", "outcome", "outcome"],
    ],
    [
      "is sent again when the machine could not reach this one to confirm it",
      [
        answered({ ok: false, error: "Could not confirm", unsent: true, retry: true }),
        answered({ ok: true, result: 1 }),
      ],
      ["agent.peers", "agent.peers"],
    ],
    [
      "is sent again when it never left this machine",
      [
        Effect.fail(new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT })),
        answered({ ok: true, result: 1 }),
      ],
      ["agent.peers", "agent.peers"],
    ],
  ] as const)
    for (const [what, input] of [
      ["a message", message],
      ["an answer", answer],
    ] as const)
      it.effect(`${what} ${name}`, () =>
        Effect.gen(function* () {
          const reach = yield* makeReach;
          script(...answers);
          const result = yield* overTime(
            reach.call(machine, "agent.peers", input, caller, Schema.Number),
          );
          expect(result).toBe(1);
          expect(sentOps()).toEqual(ops);
          expect(oneId()).toBe(1);
          expect(yield* reach.unsettledSends).toEqual([]);
        }).pipe(Effect.provide(TestLayer)),
      );

  it.effect("a refusal is final and never repeated", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      script(answered({ ok: false, error: "It is stopped.", unsent: true }));
      const error = yield* overTime(
        reach.call(machine, "thread.send", {}, caller, Schema.Number).pipe(Effect.flip),
      );
      expect(error).toMatchObject({ kind: "refused", detail: "It is stopped.", unsent: true });
      expect(sentOps()).toEqual(["thread.send"]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("an older machine is never sent an uncertain message twice", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      for (const [op, input] of [
        ["agent.peers", message],
        ["agent.peers", answer],
        // How a placed manager's cp_thread_send reaches its home.
        ["agent.peers", { action: "manage", operation: { op: "send", input: {} } }],
        ["agent.movedPeers", message],
        ["agent.peerRelay", { original: { input: message } }],
        ["thread.send", {}],
      ] as const)
        for (const kind of ["unreachable", "timeout"] as const) {
          script(
            lost(kind),
            Effect.fail(
              new PeerError({
                kind: "rejected",
                code: REACH_REFUSED,
                detail: "The linked machine refused the request (400: Bad Request).",
              }),
            ),
          );
          const error = yield* overTime(
            reach.call(machine, op, input, caller, Schema.Number).pipe(Effect.flip),
          );
          expect(error.unsent).toBeUndefined();
          expect(error.detail).toContain("Mac mini");
          expect(error.detail).toContain("It is unknown whether the message arrived");
          expect(error.detail).toContain("cp_agent_read");
          expect(error.detail).not.toMatch(/nothing was sent/i);
          expect(sentOps()).toEqual([op, "outcome"]);
          expect(yield* reach.unsettledSends).toEqual([]);
        }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a message without an outcome survives a restart and is then withdrawn", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      script(lost());
      const error = yield* overTime(
        reach.call(machine, "agent.peers", message, caller, Schema.Number).pipe(Effect.flip),
      );
      expect(error.unsent).toBeUndefined();
      expect(error.detail).toContain("Do not send it again");
      expect(sentOps().filter((op) => op === "agent.peers")).toHaveLength(1);
      const { requestId } = bodies[0]!;

      const restarted = yield* makeReach;
      const [open] = yield* restarted.unsettledSends;
      expect(open).toMatchObject({
        requestId,
        machineId: "env-mini",
        threadId: "t",
        preview: "Check the total",
        unsent: false,
      });
      script(lost(), answered(state("running")), answered(state("unknown")));
      expect(yield* restarted.resolveSend(open!)).toBe("silent");
      expect(yield* restarted.resolveSend(open!)).toBeNull();
      expect(yield* restarted.resolveSend(open!)).toEqual({ kind: "not-delivered" });
      expect(sentOps()).toEqual(["outcome", "outcome", "outcome"]);
      expect(bodies[2]).toMatchObject({ input: { requestId, close: true } });
      // A copy still on its way can no longer be confirmed either.
      const sent = { requestId, op: "agent.peers", receiver: "env-mini" };
      expect(wasSent({ ...sent, inputHash: reachInputHash(message) }, 0)).toBe(false);
      yield* restarted.forgetSend(requestId);
      expect(yield* (yield* makeReach).unsettledSends).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a Stop ends the retries, and the message is left to be withdrawn", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_threads
        (thread_id, project_id, title, model_selection_json, created_at, updated_at)
        VALUES ('t', 'p', 'Agent', '{}', '1970-01-01', '1970-01-01')`;
      yield* sql`INSERT INTO projection_thread_sessions
        (thread_id, status, active_turn_id, updated_at) VALUES ('t', 'running', 'turn', '1970-01-01')`;
      const stop = sql`UPDATE projection_thread_sessions SET status = 'stopped', active_turn_id = NULL`;
      for (const [first, unsent] of [
        [lost(), false],
        [Effect.fail(new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT })), true],
      ] as const) {
        yield* sql`UPDATE projection_thread_sessions SET status = 'running', active_turn_id = 'turn'`;
        script(first.pipe(Effect.ensuring(Effect.orDie(stop))), answered(state("unknown")));
        const error = yield* overTime(
          reach.call(machine, "agent.peers", message, caller, Schema.Number).pipe(Effect.flip),
        );
        expect(error.detail).toContain("was not sent again");
        expect(sentOps().filter((op) => op === "agent.peers")).toHaveLength(1);
        // Nobody reads the answer of a turn that is over, so the bridge reports it.
        const open = yield* reach.unsettledSends;
        expect(open).toMatchObject([{ unsent }]);
        bodies.length = 0;
        expect(yield* reach.resolveSend(open[0]!)).toEqual({ kind: "not-delivered" });
        expect(sentOps()).toEqual(unsent ? [] : ["outcome"]);
        yield* reach.forgetSend(open[0]!.requestId);
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const from = yield* epochMs;
      const result = yield* overTime(effect);
      return { result, seconds: ((yield* epochMs) - from) / 1000 };
    });
  /** A machine that takes as long as it is given, and never answers. */
  const silent = () => {
    script(lost());
    next = () =>
      Effect.sleep(Duration.millis(deadlines.at(-1) ?? 8000)).pipe(Effect.andThen(lost()));
  };

  it.effect("no message or create holds its turn for longer than half a minute", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const manage = (op: string) => ({ action: "manage", operation: { op, input: {} } });
      for (const [op, input, timeout] of [
        ["thread.send", {}],
        ["agent.peerRelay", { original: { input: message } }],
        ["agent.peers", manage("send"), 120],
        ["agent.peers", manage("create"), 120],
        ["agent.peers", manage("stop"), 120],
      ] as const) {
        silent();
        const { result, seconds } = yield* elapsed(
          reach
            .call(machine, op, input, caller, Schema.Number, {
              ...(timeout ? { timeout: Duration.seconds(timeout) } : {}),
            })
            .pipe(Effect.flip),
        );
        expect(seconds).toBeLessThanOrEqual(30);
        expect(result.uncertain).toBe(true);
        expect(result.detail).toContain("not confirmed this yet");
        expect(result.detail).toContain("Do not send it again");
        expect(result.detail).toContain("the outcome follows");
        expect(sentOps().filter((sent) => sent === op)).toHaveLength(1);
        for (const send of yield* reach.unsettledSends) yield* reach.forgetSend(send.requestId);
      }
      // Time spent finding the recipient counts.
      silent();
      const { result, seconds } = yield* elapsed(
        Effect.sleep("20 seconds").pipe(
          Effect.andThen(reach.call(machine, "thread.send", {}, caller, Schema.Number)),
          Effect.flip,
          withSendDeadline,
        ),
      );
      expect(result.uncertain).toBe(true);
      expect(seconds).toBeLessThanOrEqual(30);
      // Nothing is left for the send: it says so, and nothing goes out.
      for (const send of yield* reach.unsettledSends) yield* reach.forgetSend(send.requestId);
      silent();
      const late = yield* overTime(
        Effect.sleep("28 seconds").pipe(
          Effect.andThen(reach.call(machine, "thread.send", {}, caller, Schema.Number)),
          Effect.flip,
          withSendDeadline,
        ),
      );
      expect(late).toMatchObject({ unsent: true });
      expect(late.detail).toContain("Nothing was sent");
      expect(bodies).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("no trace of a message proves that it did not arrive only while it is recent", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const day = 24 * 60 * 60 * 1000;
      for (const [later, kind] of [
        [day / 2, "not-delivered"],
        [day, "uncertain"],
        [5 * day, "uncertain"],
        // This machine's clock was set back after it sent the message.
        [-5 * day, "uncertain"],
      ] as const) {
        yield* TestClock.setTime(10 * day);
        script(lost());
        yield* overTime(
          reach.call(machine, "agent.peers", message, caller, Schema.Number).pipe(Effect.flip),
        );
        const [open] = yield* reach.unsettledSends;
        yield* TestClock.setTime(Date.parse(open!.sentAt) + later);
        script(answered(state("unknown")));
        expect(yield* reach.resolveSend(open!), `${later}`).toEqual({ kind });
        yield* reach.forgetSend(open!.requestId);
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a jump of the clock never deletes the receipt of a recent message", () =>
    Effect.gen(function* () {
      const receipts = makeReachReceipts(yield* SqlClient.SqlClient);
      const receive = (requestId: string) =>
        receipts.once(
          {
            op: "agent.peers",
            requestId,
            caller: { ...caller, environmentId: "env-worker", label: "Worker" },
            input: message,
          },
          Effect.succeed({ ok: true, result: 1 }),
        );
      const first = receipts.outcome("env-worker", {
        requestId: "first",
        op: "agent.peers",
        inputHash: reachInputHash(message),
      });
      yield* receive("first");
      yield* TestClock.adjust("30 days");
      yield* receive("second");
      yield* TestClock.adjust("2 days");
      yield* receive("third");
      expect(yield* first).toMatchObject({ state: "done" });
      yield* TestClock.adjust("2 days");
      yield* receive("fourth");
      expect(yield* first).toEqual({ state: "unknown" });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a cancelled call leaves its outcome to the bridge", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      for (const [first, outcome] of [
        // Cancelled while the request is out.
        [Effect.never, { kind: "delivered", result: 1 }],
        // Cancelled between two attempts, when nothing had left.
        [
          Effect.fail(new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT })),
          { kind: "not-delivered" },
        ],
      ] as const) {
        script(first, answered(done));
        const fiber = yield* Effect.forkChild(
          reach.call(machine, "agent.peers", message, caller, Schema.Number),
        );
        while (bodies.length === 0) yield* Effect.yieldNow;
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const [open] = yield* reach.unsettledSends;
        expect(yield* reach.resolveSend(open!)).toEqual(outcome);
        yield* reach.forgetSend(open!.requestId);
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("what follows from a delivery runs for a late answer and for a cancelled call", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const seen: Array<number> = [];
      const onDelivered = (result: number) =>
        Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => void seen.push(result))));
      const ask = reach.call(machine, "ask", {}, caller, Schema.Number, { onDelivered });
      script(lost(), answered(done));
      yield* overTime(ask);
      expect(seen).toEqual([1]);
      script(answered({ ok: false, error: "No such Project.", unsent: true }));
      yield* ask.pipe(Effect.flip);
      expect(seen).toEqual([1]);
      // Either it ran, or the message is still open for the bridge. Never neither.
      for (let steps = 0; steps < 60; steps++) {
        seen.length = 0;
        script(answered({ ok: true, result: 1 }));
        const fiber = yield* Effect.forkChild(ask);
        for (let i = 0; i < steps; i++) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const open = yield* reach.unsettledSends;
        expect(seen.length + open.length).toBe(bodies.length === 0 ? open.length : 1);
        for (const send of open) yield* reach.forgetSend(send.requestId);
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("an error from something in between is not a refusal", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const gateway = Effect.fail(new PeerError({ kind: "rejected", detail: "502" }));
      script(gateway, answered(done));
      expect(yield* overTime(reach.call(machine, "thread.send", {}, caller, Schema.Number))).toBe(
        1,
      );
      expect(sentOps()).toEqual(["thread.send", "outcome"]);
    }).pipe(Effect.provide(TestLayer)),
  );

  const relay = { callerId: "env-worker", requestId: "original" };
  it.effect(
    "a relayed message stays open for the machine that asked, until its outcome is known",
    () =>
      Effect.gen(function* () {
        const reach = yield* makeReach;
        const sql = yield* SqlClient.SqlClient;
        const receipts = makeReachReceipts(sql);
        const request = {
          op: "agent.peers" as const,
          requestId: relay.requestId,
          caller: { ...caller, environmentId: relay.callerId, label: "Worker" },
          input: message,
        };
        const asked = {
          requestId: relay.requestId,
          op: request.op,
          inputHash: reachInputHash(message),
        };
        script(lost());
        const error = yield* overTime(
          reach
            .call(machine, "agent.peerRelay", { original: request }, caller, Schema.Number, {
              relay,
            })
            .pipe(Effect.flip),
        );
        expect(error).toMatchObject({ uncertain: true, open: true });
        // An older caller only shows this text, so it must hold on its own.
        expect(error.detail).toContain("Check the agent with cp_agent_read");
        expect(error.detail).not.toMatch(/follows|keeps checking|Nothing was sent/);
        const response = yield* receipts.once(
          request,
          Effect.succeed({ ok: false, error: error.detail, uncertain: true, open: true }),
        );
        expect(response).toMatchObject({ open: true });
        expect(yield* receipts.outcome(relay.callerId, asked)).toEqual({ state: "open" });

        const [open] = yield* (yield* makeReach).unsettledSends;
        expect(open).toMatchObject({ relay });
        script(answered(done));
        const outcome = { kind: "delivered", result: 1 } as const;
        expect(yield* reach.resolveSend(open!)).toEqual(outcome);
        yield* reach.settleRelay(open!, outcome);
        const settled = { state: "done", response: { ok: true, result: 1 } };
        expect(yield* receipts.outcome(relay.callerId, asked)).toEqual(settled);
        // A known answer stays.
        yield* reach.settleRelay(open!, { kind: "not-delivered" });
        expect(yield* receipts.outcome(relay.callerId, asked)).toEqual(settled);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a machine that restarted while it relayed still says the outcome is open", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const request = {
        op: "agent.peers" as const,
        requestId: relay.requestId,
        caller: { ...caller, environmentId: relay.callerId, label: "Worker" },
        input: message,
      };
      const asked = {
        requestId: relay.requestId,
        op: request.op,
        inputHash: reachInputHash(message),
      };
      const cut = yield* Effect.forkChild(makeReachReceipts(sql).once(request, Effect.never));
      for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
      yield* Fiber.interrupt(cut);
      let passedOn = true;
      const restarted = makeReachReceipts(sql, () => Effect.sync(() => passedOn));
      expect(yield* restarted.outcome(relay.callerId, asked)).toEqual({ state: "open" });
      let runs = 0;
      const refuse = Effect.sync(() => {
        runs++;
        return { ok: false as const, error: "It is settled.", unsent: true as const };
      });
      expect(yield* restarted.once(request, refuse)).toMatchObject({ open: true, uncertain: true });
      expect(runs).toBe(0);
      // Not passed on: a repeat runs again, and its refusal proves nothing about the first run.
      passedOn = false;
      expect(yield* restarted.outcome(relay.callerId, asked)).toEqual({ state: "interrupted" });
      const again = yield* restarted.once(request, refuse);
      expect(again).toMatchObject({
        ok: false,
        uncertain: true,
        error: expect.stringMatching(
          /earlier attempt may have been delivered.*Check.*It is settled/,
        ),
      });
      expect(again).not.toHaveProperty("unsent");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a failed read of the sending turn neither sends again nor counts as its end", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      const sql = yield* SqlClient.SqlClient;
      const down = Effect.fail(
        new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT }),
      );
      const hide = sql`ALTER TABLE projection_threads RENAME TO hidden_threads`;
      const show = sql`ALTER TABLE hidden_threads RENAME TO projection_threads`;
      script(down.pipe(Effect.ensuring(Effect.orDie(hide))), answered({ ok: true, result: 1 }));
      const fiber = yield* Effect.forkChild(
        reach.call(machine, "agent.peers", message, caller, Schema.Number),
      );
      while (bodies.length === 0) yield* Effect.yieldNow;
      yield* TestClock.adjust("3 seconds");
      expect(bodies).toHaveLength(1);
      yield* show;
      expect(yield* overTime(Fiber.join(fiber))).toBe(1);
      expect(oneId()).toBe(1);
    }).pipe(Effect.provide(TestLayer)),
  );

  describe("order", () => {
    const takeTurn = (turn: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_threads
          (thread_id, project_id, title, model_selection_json, created_at, updated_at)
          VALUES ('t', 'p', 'Agent', '{}', '1970-01-01', '1970-01-01') ON CONFLICT DO NOTHING`;
        yield* sql`DELETE FROM projection_thread_sessions`;
        yield* sql`INSERT INTO projection_thread_sessions
          (thread_id, status, active_turn_id, updated_at) VALUES ('t', 'running', ${turn}, '1970-01-01')`;
      });
    const say = (text: string) => ({ action: "message", message: text });
    /** A receiver with real receipts, whose first message takes a while and whose link can fail. */
    const receiver = (options: { readonly works: number; readonly losesFirst: boolean }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const receipts = makeReachReceipts(sql);
        const delivered: Array<string> = [];
        script(answered(null));
        next = () => {
          const body = bodies.at(-1)! as unknown as ReachRequest;
          if (body.op === "outcome")
            return receipts.outcome("env-macbook", body.input as never).pipe(
              Effect.orDie,
              Effect.map((result) => ({ ok: true, result })),
            );
          const { message: text } = body.input as { message: string };
          if (text === "first" && options.losesFirst)
            return Effect.sleep("1 second").pipe(Effect.andThen(lost()));
          const run = receipts.once(
            body,
            Effect.sleep(text === "first" ? options.works : 1).pipe(
              Effect.andThen(Effect.sync(() => void delivered.push(text))),
              Effect.as({ ok: true as const, result: 1 }),
            ),
          );
          return run.pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => lost() }));
        };
        return delivered;
      });

    it.effect("a later turn's message waits for one that is still being carried out", () =>
      Effect.gen(function* () {
        const reach = yield* makeReach;
        yield* takeTurn("one");
        const delivered = yield* receiver({ works: 40_000, losesFirst: false });
        const send = (text: string) =>
          reach.call(machine, "agent.peers", say(text), caller, Schema.Number);
        const first = yield* overTime(send("first").pipe(Effect.flip));
        expect(first.uncertain).toBe(true);
        yield* takeTurn("two");
        expect(yield* overTime(send("second"))).toBe(1);
        expect(delivered).toEqual(["first", "second"]);
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect("a later message is refused, not sent early, when the wait takes too long", () =>
      Effect.gen(function* () {
        const reach = yield* makeReach;
        yield* takeTurn("one");
        const delivered = yield* receiver({ works: 600_000, losesFirst: false });
        const send = (text: string) =>
          reach.call(machine, "agent.peers", say(text), caller, Schema.Number);
        yield* overTime(send("first").pipe(Effect.flip));
        yield* takeTurn("two");
        const { result, seconds } = yield* elapsed(send("second").pipe(Effect.flip));
        expect(result).toMatchObject({ unsent: true });
        expect(result.detail).toContain("earlier message");
        expect(seconds).toBeLessThanOrEqual(30);
        expect(delivered).toEqual([]);
        expect(yield* reach.unsettledSends).toHaveLength(1);
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect("a message that never arrived is withdrawn before a later one goes out", () =>
      Effect.gen(function* () {
        const reach = yield* makeReach;
        const receipts = makeReachReceipts(yield* SqlClient.SqlClient);
        yield* takeTurn("one");
        const delivered = yield* receiver({ works: 1, losesFirst: true });
        const send = (text: string) =>
          reach.call(machine, "agent.peers", say(text), caller, Schema.Number);
        yield* overTime(send("first").pipe(Effect.flip));
        const late = bodies[0]! as unknown as ReachRequest;
        yield* takeTurn("two");
        expect(yield* overTime(send("second"))).toBe(1);
        // The copy that was stuck on its way: refused on both sides.
        expect(
          wasSent(
            {
              requestId: late.requestId,
              op: late.op,
              inputHash: reachInputHash(late.input),
              receiver: machine.id,
            },
            yield* epochMs,
          ),
        ).toBe(false);
        expect(yield* receipts.once(late, Effect.die("must not run"))).toMatchObject({
          ok: false,
          unsent: true,
        });
        expect(delivered).toEqual(["second"]);
      }).pipe(Effect.provide(TestLayer)),
    );
  });

  it.effect("a read and a receipt are asked again until the machine answers", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      for (const input of [{ action: "read" }, { action: "receipt" }, { ...answer, check: true }]) {
        script(lost(), lost("unreachable"), answered({ ok: true, result: 1 }));
        expect(
          yield* overTime(reach.call(machine, "agent.peers", input, caller, Schema.Number)),
        ).toBe(1);
        expect(oneId()).toBe(3);
        script(lost());
        const error = yield* overTime(
          reach.call(machine, "agent.peers", input, caller, Schema.Number).pipe(Effect.flip),
        );
        expect(error.kind).toBe("timeout");
        // A machine known to be asleep is not waited for.
        script(lost());
        status = "offline";
        yield* reach.call(machine, "agent.peers", input, caller, Schema.Number).pipe(Effect.flip);
        expect(bodies).toHaveLength(1);
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("reports what a machine that answered said, never that it is offline", () =>
    Effect.gen(function* () {
      const error = yield* failure(
        new PeerError({
          kind: "rejected",
          code: REACH_REFUSED,
          detail: "The linked machine refused the request (413: Request too large).",
        }),
      );
      expect(error.kind).toBe("refused");
      expect(error.detail).toBe(
        "Mac mini: The linked machine refused the request (413: Request too large).",
      );
    }),
  );

  it.effect("keeps a timeout apart: the machine may still finish", () =>
    Effect.gen(function* () {
      const error = yield* failure(new PeerError({ kind: "timeout", detail: "slow" }));
      expect(error.kind).toBe("timeout");
      expect(error.detail).toContain("may still finish");
    }),
  );

  it.effect("remembers each request it sends, so the callee can confirm it", () =>
    Effect.gen(function* () {
      next = () => Effect.succeed({ ok: true, result: 1 });
      bodies.length = 0;
      const reach = yield* makeReach;
      yield* reach.call(machine, "describe", {}, caller, Schema.Number);
      const requestId = bodies[0]?.requestId ?? "";
      const exact = {
        requestId,
        op: "describe",
        inputHash: reachInputHash({}),
        receiver: "env-mini",
      };
      expect(wasSent(exact, 0)).toBe(true);
      // Replayed elsewhere, as another op, or with another input: not what this machine sent.
      expect(wasSent({ ...exact, receiver: "env-other" }, 0)).toBe(false);
      expect(wasSent({ ...exact, op: "thread.send" }, 0)).toBe(false);
      expect(wasSent({ ...exact, inputHash: reachInputHash({ x: 1 }) }, 0)).toBe(false);
      expect(wasSent({ ...exact, requestId: "someone-else" }, 0)).toBe(false);
    }).pipe(Effect.provide(TestLayer)),
  );
});

describe("Reach.overview cache recovery", () => {
  it.effect(
    "replaces stale and persisted peer snapshots, including cleared questions and empty boards",
    () =>
      Effect.gen(function* () {
        const project = (projectId: string, question: string | null) => ({
          projectId,
          title: projectId,
          coordinatorThreadId: `${projectId}-coordinator`,
          coordinatorPhase: "idle",
          needsYou:
            question === null
              ? []
              : [
                  {
                    statusId: question,
                    title: question,
                    question: "Continue?",
                    recommendation: "Continue",
                  },
                ],
          moving: [],
        });
        const old: OverviewResult = {
          snapshotSequence: 10,
          projects: [project("control-plane", "assistant-tasks"), project("hometrace", null)],
          workspaces: [],
        };
        const current: OverviewResult = {
          snapshotSequence: 30,
          projects: [project("control-plane", null), project("hometrace", "inspection-follow-up")],
          workspaces: [],
        };
        next = () => Effect.succeed({ ok: true, result: old });
        const reach = yield* makeReach;
        expect((yield* reach.overview(machine, caller)).result).toEqual(old);
        const timeout = () =>
          Effect.fail(new PeerError({ kind: "timeout", detail: "did not answer in time" }));
        next = timeout;
        expect((yield* reach.overview(machine, caller).pipe(Effect.flip)).lastKnown).toEqual(old);
        next = () => Effect.succeed({ ok: true, result: current });
        expect((yield* reach.overview(machine, caller)).result).toEqual(current);
        next = timeout;
        expect((yield* reach.overview(machine, caller).pipe(Effect.flip)).lastKnown).toEqual(
          current,
        );
        // A new Reach instance reads the last successful peer snapshot from disk, not the old question.
        const restarted = yield* makeReach;
        expect((yield* restarted.overview(machine, caller).pipe(Effect.flip)).lastKnown).toEqual(
          current,
        );
        const empty: OverviewResult = {
          snapshotSequence: 31,
          projects: [project("control-plane", null), project("hometrace", null)],
          workspaces: [],
        };
        next = () => Effect.succeed({ ok: true, result: empty });
        yield* restarted.overview(machine, caller);
        next = timeout;
        const restartedAfterClear = yield* makeReach;
        const cached = yield* restartedAfterClear.overview(machine, caller).pipe(Effect.flip);
        expect(cached.lastKnown).toEqual(empty);
        expect(cached.lastKnown?.projects.flatMap((entry) => entry.needsYou)).toEqual([]);
      }).pipe(Effect.provide(TestLayer)),
  );
});
