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
import { reachInputHash, wasSent } from "./reachSent.ts";
import type { OverviewResult } from "./reachProtocol.ts";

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
    it.effect(`a message ${name}`, () =>
      Effect.gen(function* () {
        const reach = yield* makeReach;
        script(...answers);
        const result = yield* overTime(
          reach.call(machine, "agent.peers", message, caller, Schema.Number),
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
        stopped: false,
      });
      script(lost(), answered(state("running")), answered(state("unknown")));
      expect(yield* restarted.resolveSend(open!)).toBeNull();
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
      for (const [first, unsettled] of [
        [lost(), 1],
        [Effect.fail(new PeerError({ kind: "unreachable", detail: "down", code: NOT_SENT })), 0],
      ] as const) {
        yield* sql`UPDATE projection_thread_sessions SET status = 'running', active_turn_id = 'turn'`;
        script(first.pipe(Effect.ensuring(Effect.orDie(stop))), answered(state("unknown")));
        const error = yield* overTime(
          reach.call(machine, "agent.peers", message, caller, Schema.Number).pipe(Effect.flip),
        );
        expect(error.detail).toContain("was not sent again");
        expect(sentOps().filter((op) => op === "agent.peers")).toHaveLength(1);
        const open = yield* reach.unsettledSends;
        expect(open).toHaveLength(unsettled);
        for (const send of open) {
          expect(send.stopped).toBe(true);
          yield* reach.forgetSend(send.requestId);
        }
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("a read and a receipt are asked again until the machine answers", () =>
    Effect.gen(function* () {
      const reach = yield* makeReach;
      for (const input of [{ action: "read" }, { action: "receipt" }]) {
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
