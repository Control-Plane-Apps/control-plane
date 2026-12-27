import {
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  ProjectId,
  TaskId,
  ThreadId,
  type ClientOrchestrationCommand,
  type Task,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import { isAtomCommandInterrupted, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import { createProposalAnswers } from "./taskProposalAnswers.ts";

const HOME = EnvironmentId.make("environment-1");
const SUGGESTION = TaskId.make("p1");
const UNCONFIRMED =
  "This could not be confirmed, so it may have gone through. It is safe to try again.";
/** Longer than an answer may take: two sends and two checks of the task list. */
const LIMIT = "135 seconds";

const refused = new OrchestrationDispatchCommandError({
  message: "That proposal is no longer waiting.",
});

interface StuckSend {
  readonly command: ClientOrchestrationCommand;
  readonly answer: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchCommandError>;
}

/**
 * The apps' path for one suggestion: pending buttons, the real command queue
 * and a server that stays connected. While `stuck`, sends get no answer.
 */
const makeHarness = Effect.fn("TestStuckAnswers.make")(function* (
  options: { readonly taskList?: "unreadable" } = {},
) {
  const tasks = new Map<string, Task>([
    [
      SUGGESTION,
      {
        id: SUGGESTION,
        title: "Confirm the copy",
        status: "todo",
        home: { kind: "date", date: "2026-12-22" },
        createdAt: "2026-12-22T09:00:00.000Z",
        updatedAt: "2026-12-22T09:00:00.000Z",
        proposal: {
          projectId: ProjectId.make("project-1"),
          threadId: ThreadId.make("coordinator"),
          proposedAt: "2026-12-22T09:00:00.000Z",
        },
      } as Task,
    ],
  ]);
  const accepted = new Set<string>();
  const received: string[] = [];
  const stuckSends: StuckSend[] = [];
  let stuck = true;
  let added = 0;

  /** The server's own rules: one receipt per command id, one answer per suggestion. */
  const decide = (command: ClientOrchestrationCommand) =>
    Effect.gen(function* () {
      if (command.type !== "task.proposal.respond") return yield* Effect.die("unexpected command");
      if (accepted.has(command.commandId)) return { sequence: 1 };
      const stored = tasks.get(command.taskId);
      if (stored?.proposal === undefined || stored.proposal.acceptedAt !== undefined) {
        return yield* refused;
      }
      if (command.accept) {
        added += 1;
        tasks.set(command.taskId, {
          ...stored,
          proposal: { ...stored.proposal, acceptedAt: command.createdAt },
        });
      } else tasks.delete(command.taskId);
      accepted.add(command.commandId);
      return { sequence: 1 };
    });

  const client = {
    [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command: ClientOrchestrationCommand) =>
      Effect.gen(function* () {
        received.push(command.commandId);
        if (!stuck) return yield* decide(command);
        const answer = yield* Deferred.make<
          { sequence: number },
          OrchestrationDispatchCommandError
        >();
        stuckSends.push({ command, answer });
        return yield* Deferred.await(answer);
      }),
    [ORCHESTRATION_WS_METHODS.subscribeShell]: () =>
      options.taskList === "unreadable" && stuck
        ? Stream.never
        : Stream.suspend(() =>
            Stream.make({
              kind: "snapshot",
              snapshot: { snapshotSequence: 7, tasks: [...tasks.values()] },
            }),
          ),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: HOME,
      label: "Test environment",
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor["Service"]);
  let ids = 0;
  const atoms = createProjectEnvironmentAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(
          EnvironmentRegistry,
          EnvironmentRegistry.of({
            run: (_environmentId, effect) =>
              Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          } as EnvironmentRegistry["Service"]),
        ),
        Layer.succeed(
          Crypto.Crypto,
          Crypto.make({
            randomBytes: (size) => new Uint8Array(size).fill(++ids),
            digest: (_algorithm, data) => Effect.succeed(data),
          }),
        ),
        // The commands run on the test's clock.
        Layer.succeed(Clock.Clock, yield* Clock.Clock),
      ),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );

  const answers = createProposalAnswers();
  const alerts: string[] = [];
  /** One tap, reported the way the apps do. */
  const tap = (accept: boolean) => {
    const outcome: { done?: boolean } = {};
    void answers
      .run(SUGGESTION, accept, async () => {
        const result = await runAtomCommand(
          registry,
          atoms.respondToTaskProposal,
          { environmentId: HOME, input: { taskId: SUGGESTION, accept } },
          { reportFailure: false },
        );
        if (result._tag === "Success") return true;
        if (!isAtomCommandInterrupted(result)) {
          alerts.push((squashAtomCommandFailure(result) as Error).message);
        }
        return false;
      })
      .then((done) => {
        outcome.done = done;
      });
    return outcome;
  };
  return {
    tap,
    alerts,
    received,
    stuckSends,
    tasks,
    added: () => added,
    pending: () => answers.getSnapshot().get(SUGGESTION),
    recover: () => {
      stuck = false;
    },
    decide,
  };
});

/** Runs everything that is ready, including the command queue's promises. */
const settle = Effect.gen(function* () {
  for (let index = 0; index < 100; index += 1) yield* Effect.yieldNow;
});

/** Moves the clock in steps, so each wait starts when the one before it ends. */
const advance = Effect.fn("TestStuckAnswers.advance")(function* (duration: Duration.Input) {
  const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(duration);
  yield* settle;
  while ((yield* Clock.currentTimeMillis) < end) {
    yield* TestClock.adjust("1 second");
    yield* settle;
  }
});

describe("an answer the connected server never gives", () => {
  it.effect("frees both buttons with one message, whether or not the task list can be read", () =>
    Effect.gen(function* () {
      for (const options of [{}, { taskList: "unreadable" }] as const) {
        const app = yield* makeHarness(options);
        const outcome = app.tap(true);
        yield* advance("30 seconds");
        expect(app.pending()).toBe("add");
        expect(app.alerts).toEqual([]);

        yield* advance(LIMIT);
        expect(app.pending()).toBeUndefined();
        expect(outcome.done).toBe(false);
        expect(app.alerts).toEqual([UNCONFIRMED]);
        // Whatever was sent again carried the same command id.
        expect(new Set(app.received).size).toBe(1);
      }
    }),
  );

  it.effect("sends the answer again by itself when the server recovers meanwhile", () =>
    Effect.gen(function* () {
      const app = yield* makeHarness();
      const outcome = app.tap(true);
      yield* advance("30 seconds");
      app.recover();
      yield* advance("30 seconds");
      expect(outcome.done).toBe(true);
      expect(app.received).toHaveLength(2);
      expect(app.received[1]).toBe(app.received[0]);
      expect(app.alerts).toEqual([]);
      // The first send lands after its own resend.
      yield* app.decide(app.stuckSends[0]!.command);
      expect(app.added()).toBe(1);
    }),
  );

  it.effect("sends a retry without waiting for the stuck one, and adds the task once", () =>
    Effect.gen(function* () {
      const app = yield* makeHarness();
      app.tap(true);
      yield* advance(LIMIT);
      const sent = app.received.length;

      app.recover();
      const retry = app.tap(true);
      yield* settle;
      expect(app.received.length).toBe(sent + 1);
      expect(app.received.at(-1)).not.toBe(app.received[0]);
      expect(retry.done).toBe(true);
      expect(app.pending()).toBeUndefined();
      expect(app.alerts).toEqual([UNCONFIRMED]);
      expect(app.added()).toBe(1);

      // The server gets round to the first sends only now: refused, not added again.
      for (const { command } of app.stuckSends) yield* Effect.exit(app.decide(command));
      expect(app.added()).toBe(1);
    }),
  );

  it.effect("ignores a late success, and counts the retry as done", () =>
    Effect.gen(function* () {
      const app = yield* makeHarness();
      app.tap(true);
      yield* advance(LIMIT);

      // A newer tap is under way when the first add lands and is answered.
      const retry = app.tap(true);
      yield* settle;
      const [first, ...others] = app.stuckSends;
      yield* Deferred.succeed(first!.answer, yield* app.decide(first!.command));
      yield* settle;
      expect(app.pending()).toBe("add");
      expect(retry.done).toBeUndefined();
      expect(app.alerts).toEqual([UNCONFIRMED]);

      const last = others.at(-1)!;
      expect(last.command.commandId).not.toBe(first!.command.commandId);
      yield* Deferred.failSync(last.answer, () => refused);
      yield* settle;
      expect(retry.done).toBe(true);
      expect(app.pending()).toBeUndefined();
      expect(app.alerts).toEqual([UNCONFIRMED]);
      expect(app.added()).toBe(1);
    }),
  );

  it.effect("ignores a late failure while a newer answer is under way", () =>
    Effect.gen(function* () {
      const app = yield* makeHarness();
      app.tap(true);
      yield* advance(LIMIT);
      const late = [...app.stuckSends];

      app.tap(false);
      yield* settle;
      for (const { answer } of late) yield* Deferred.failSync(answer, () => refused);
      yield* settle;
      expect(app.pending()).toBe("dismiss");
      expect(app.alerts).toEqual([UNCONFIRMED]);
    }),
  );

  it.effect("tells the truth about a dismiss after a stuck add", () =>
    Effect.gen(function* () {
      // The add had landed: the dismiss says so and the task stays.
      const landed = yield* makeHarness({ taskList: "unreadable" });
      landed.tap(true);
      yield* advance(LIMIT);
      yield* landed.decide(landed.stuckSends[0]!.command);
      landed.recover();
      const refusedDismiss = landed.tap(false);
      yield* settle;
      expect(refusedDismiss.done).toBe(false);
      expect(landed.alerts).toHaveLength(2);
      expect(landed.alerts[1]).toMatch(/already added/);
      expect(landed.tasks.size).toBe(1);

      // It had not: the dismiss wins, and the add cannot bring it back later.
      const waiting = yield* makeHarness();
      waiting.tap(true);
      yield* advance(LIMIT);
      waiting.recover();
      const dismiss = waiting.tap(false);
      yield* settle;
      expect(dismiss.done).toBe(true);
      expect(waiting.alerts).toEqual([UNCONFIRMED]);
      for (const { command } of waiting.stuckSends) yield* Effect.exit(waiting.decide(command));
      expect(waiting.tasks.size).toBe(0);
      expect(waiting.added()).toBe(0);
    }),
  );
});
