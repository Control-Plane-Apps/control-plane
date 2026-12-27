import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  ProjectId,
  ThreadId,
  TaskId,
  type ClientOrchestrationCommand,
  type Task,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/unstable/rpc";
import { TestClock } from "effect/testing";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { sanitizeThreadErrorMessage } from "../errors/transport.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  archiveThread,
  createProject,
  createTask,
  respondToTaskProposal,
  revertThreadCheckpoint,
  reorderActiveThread,
  settleThread,
  startThreadTurn,
  type StartThreadTurnInput,
  stopThreadSession,
  unsettleThread,
} from "./commands.ts";

const TEST_CRYPTO_LAYER = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => new Uint8Array(size),
    digest: (_algorithm, data) => Effect.succeed(data),
  }),
);

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const makeSupervisor = Effect.fn("TestEnvironmentCommands.makeSupervisor")(function* (
  dispatched: ClientOrchestrationCommand[],
) {
  const client = {
    [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command: ClientOrchestrationCommand) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: dispatched.length };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

describe("environment commands", () => {
  it.effect("uses the same create receipt for a board reservation on either client", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const taskId = TaskId.make("reserved");
      for (let device = 0; device < 2; device++) {
        const supervisor = yield* makeSupervisor(dispatched);
        yield* createTask({
          reserved: true,
          taskId,
          title: "Transfer",
          home: { kind: "date", date: "2026-12-02" },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      }
      expect(dispatched.map((c) => c.commandId)).toEqual([
        "status-task:reserved",
        "status-task:reserved",
      ]);
      expect(dispatched.every((c) => !("reserved" in c))).toBe(true);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("adds generated command metadata", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);

      const result = yield* createProject({
        projectId: ProjectId.make("project-1"),
        title: "Project",
        workspaceRoot: "/workspace/project",
        createdAt: "2026-06-06T00:00:00.000Z",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(result).toEqual({ sequence: 1 });
      expect(dispatched).toEqual([
        {
          type: "project.create",
          commandId: "00000000-0000-4000-8000-000000000000",
          projectId: "project-1",
          title: "Project",
          workspaceRoot: "/workspace/project",
          createdAt: "2026-06-06T00:00:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("uses a distinct command when keeping workspace changes", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);
      for (const restoreFiles of [undefined, true, false]) {
        yield* revertThreadCheckpoint({
          commandId: CommandId.make("rewind-command"),
          threadId: ThreadId.make("thread-1"),
          turnCount: 0,
          ...(restoreFiles !== undefined ? { restoreFiles } : {}),
          createdAt: "2026-06-06T00:01:00.000Z",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      }
      expect(dispatched.map((command) => command.type)).toEqual([
        "thread.checkpoint.revert",
        "thread.checkpoint.revert",
        "thread.conversation.revert",
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("preserves caller metadata for idempotent queued commands", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);

      yield* stopThreadSession({
        commandId: CommandId.make("queued-command"),
        threadId: ThreadId.make("thread-1"),
        createdAt: "2026-06-06T00:01:00.000Z",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(dispatched).toEqual([
        {
          type: "thread.session.stop",
          commandId: "queued-command",
          threadId: "thread-1",
          createdAt: "2026-06-06T00:01:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("does not add timestamps to commands without createdAt", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);

      yield* archiveThread({
        commandId: CommandId.make("archive-command"),
        threadId: ThreadId.make("thread-1"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(dispatched).toEqual([
        {
          type: "thread.archive",
          commandId: "archive-command",
          threadId: "thread-1",
        },
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("dispatches settle and unsettle commands without timestamps", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);

      yield* settleThread({
        commandId: CommandId.make("settle-command"),
        threadId: ThreadId.make("thread-1"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      yield* unsettleThread({
        commandId: CommandId.make("unsettle-command"),
        threadId: ThreadId.make("thread-1"),
        reason: "user",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(dispatched).toEqual([
        {
          type: "thread.settle",
          commandId: "settle-command",
          threadId: "thread-1",
        },
        {
          type: "thread.unsettle",
          commandId: "unsettle-command",
          threadId: "thread-1",
          reason: "user",
        },
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("sends an active order key without changing activity timestamps", () =>
    Effect.gen(function* () {
      const dispatched: ClientOrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor(dispatched);
      yield* reorderActiveThread({
        commandId: CommandId.make("reorder-command"),
        threadId: ThreadId.make("thread-1"),
        orderKey: "mf",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      expect(dispatched).toEqual([
        {
          type: "thread.active.reorder",
          commandId: "reorder-command",
          threadId: "thread-1",
          orderKey: "mf",
        },
      ]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );
});

/**
 * A server from before repeated answers were accepted: commands dedupe by id,
 * and any answer to a proposal that is not waiting is refused.
 */
const makeProposalServer = Effect.fn("TestProposalServer.make")(function* (
  options: {
    /** What the connection does to each answer in turn: default `deliver`. */
    readonly network?: Array<"deliver" | "lose-response" | "lose-request" | "interrupt-response">;
    /** Reconnects after a drop unless false. */
    readonly reconnects?: boolean;
    /** The first task list read still lands on the closed session. */
    readonly closedSessionLingers?: boolean;
    /** The task list never arrives, or the connection goes away right after it. */
    readonly taskList?: "unreadable" | "then-disconnects";
  } = {},
) {
  const proposal: Task = {
    id: TaskId.make("p1"),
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
  } as Task;
  const tasks = new Map<string, Task>([[proposal.id, proposal]]);
  const accepted = new Set<string>();
  const received: string[] = [];
  let refusal: string | null = null;
  let snapshots = 0;
  const network = [...(options.network ?? [])];

  const decide = (command: ClientOrchestrationCommand) =>
    Effect.gen(function* () {
      if (command.type !== "task.proposal.respond") return yield* Effect.die("unexpected command");
      received.push(command.commandId);
      if (accepted.has(command.commandId)) return { sequence: 1 };
      const stored = tasks.get(command.taskId);
      const detail =
        refusal ??
        (stored?.proposal === undefined || stored.proposal.acceptedAt !== undefined
          ? "That proposal is no longer waiting."
          : null);
      if (detail !== null) return yield* new OrchestrationDispatchCommandError({ message: detail });
      if (command.accept) {
        tasks.set(command.taskId, {
          ...stored!,
          proposal: { ...stored!.proposal!, acceptedAt: command.createdAt },
        });
      } else tasks.delete(command.taskId);
      accepted.add(command.commandId);
      return { sequence: 1 };
    });

  const supervisor = yield* makeSupervisor([]);
  const drop = Effect.gen(function* () {
    const live = yield* SubscriptionRef.get(supervisor.session);
    yield* SubscriptionRef.set(supervisor.session, Option.none());
    if (options.reconnects !== false) yield* SubscriptionRef.set(supervisor.session, live);
  });
  const lost = new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: null }),
  });
  const client = {
    [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command: ClientOrchestrationCommand) => {
      switch (network.shift() ?? "deliver") {
        case "deliver":
          return decide(command);
        case "lose-response":
          return decide(command).pipe(Effect.andThen(drop), Effect.andThen(Effect.fail(lost)));
        case "lose-request":
          return drop.pipe(Effect.andThen(Effect.fail(lost)));
        case "interrupt-response":
          return decide(command).pipe(Effect.andThen(drop), Effect.andThen(Effect.interrupt));
      }
    },
    [ORCHESTRATION_WS_METHODS.subscribeShell]: () => {
      snapshots += 1;
      if (options.closedSessionLingers === true && snapshots === 1) {
        return Stream.fromEffect(Effect.interrupt);
      }
      if (options.taskList === "unreadable") return Stream.never;
      const list = Stream.make({
        kind: "snapshot",
        snapshot: { snapshotSequence: 7, tasks: [...tasks.values()] },
      });
      return options.taskList === "then-disconnects"
        ? list.pipe(Stream.ensuring(SubscriptionRef.set(supervisor.session, Option.none())))
        : list;
    },
  } as unknown as WsRpcProtocolClient;
  const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
  yield* SubscriptionRef.set(supervisor.session, Option.some({ ...session, client }));

  let taps = 0;
  return {
    tasks,
    received,
    snapshots: () => snapshots,
    refuse: (message: string | null) => {
      refusal = message;
    },
    disconnect: SubscriptionRef.set(supervisor.session, Option.none()),
    /** One tap: every tap makes its own command id, as the apps do. */
    tap: (accept: boolean) =>
      respondToTaskProposal({
        taskId: proposal.id,
        accept,
        commandId: CommandId.make(`tap-${++taps}`),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
  };
});

/** Lets a forked answer run until it waits on a timer, then moves the clock. */
const advance = Effect.fn("TestProposalServer.advance")(function* (duration: Duration.Input) {
  for (let index = 0; index < 50; index += 1) yield* Effect.yieldNow;
  yield* TestClock.adjust(duration);
});

describe("answering a proposed task", () => {
  it.effect("counts an add as done when only its response was lost", () =>
    Effect.gen(function* () {
      for (const loss of ["lose-response", "interrupt-response"] as const) {
        const server = yield* makeProposalServer({ network: [loss] });
        yield* server.tap(true);
        expect([...server.tasks.values()]).toHaveLength(1);
        expect(server.tasks.get("p1")?.proposal?.acceptedAt).toBeDefined();
        expect(server.received).toEqual(["tap-1"]);
      }
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("keeps checking while the closed session is still being replaced", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer({
        network: ["interrupt-response"],
        closedSessionLingers: true,
      });
      const fiber = yield* server.tap(true).pipe(Effect.forkChild);
      yield* advance("1 second");
      expect(yield* Fiber.join(fiber)).toEqual({ sequence: 7 });
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("counts a second add as done on a server that refuses it", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer();
      yield* server.tap(true);
      yield* server.tap(true);
      expect(server.received).toEqual(["tap-1", "tap-2"]);
      expect(server.tasks.size).toBe(1);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("sends an add that never arrived again under the same command id", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer({ network: ["lose-request"] });
      yield* server.tap(true);
      expect(server.received).toEqual(["tap-1"]);
      expect(server.tasks.get("p1")?.proposal?.acceptedAt).toBeDefined();
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("says a dismissed or withdrawn suggestion was not added", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer();
      yield* server.tap(false);
      const error = yield* server.tap(true).pipe(Effect.flip);
      expect(error.message).toMatch(/dismissed, withdrawn or deleted.*not added/);
      expect(server.tasks.size).toBe(0);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("counts a repeated dismiss as done, but not a dismiss after an add", () =>
    Effect.gen(function* () {
      const dismissed = yield* makeProposalServer({ network: ["lose-response"] });
      yield* dismissed.tap(false);
      yield* dismissed.tap(false);
      expect(dismissed.tasks.size).toBe(0);

      const added = yield* makeProposalServer();
      yield* added.tap(true);
      const error = yield* added.tap(false).pipe(Effect.flip);
      expect(error.message).toMatch(/already added/);
      expect(added.tasks.size).toBe(1);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("still reports a real refusal, and the next try works", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer();
      server.refuse("The server is restarting.");
      const error = yield* server.tap(true).pipe(Effect.flip);
      expect(error.message).toBe("The server is restarting.");
      expect(server.received).toEqual(["tap-1"]);
      expect(server.tasks.get("p1")?.proposal?.acceptedAt).toBeUndefined();
      server.refuse(null);
      yield* server.tap(true);
      expect(server.tasks.get("p1")?.proposal?.acceptedAt).toBeDefined();
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("says so when a dropped connection never comes back to confirm", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer({ network: ["lose-response"], reconnects: false });
      const fiber = yield* server.tap(true).pipe(Effect.flip, Effect.forkChild);
      yield* advance("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toMatch(/could not be confirmed.*safe to try again/);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("does not show a refusal it could not check as a failed add", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer({ taskList: "unreadable" });
      yield* server.tap(true);
      const fiber = yield* server.tap(true).pipe(Effect.flip, Effect.forkChild);
      yield* advance("10 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toMatch(/could not be confirmed.*safe to try again/);
      expect(server.received).toEqual(["tap-1", "tap-2"]);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("says an answer may have landed when it cannot be sent again", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer({
        network: ["lose-request"],
        taskList: "then-disconnects",
      });
      const error = yield* server.tap(true).pipe(Effect.flip);
      expect(error.message).toMatch(/could not be confirmed.*safe to try again/);
      expect(server.snapshots()).toBe(1);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("fails at once when nothing could be sent", () =>
    Effect.gen(function* () {
      const server = yield* makeProposalServer();
      yield* server.disconnect;
      const error = yield* server.tap(true).pipe(Effect.flip);
      expect(error._tag).toBe("EnvironmentRpcUnavailableError");
      expect(server.snapshots()).toBe(0);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );
});

describe("sending a message over a connection that drops", () => {
  const lost = new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({ message: "socket closed", cause: null }),
  });
  const refused = new OrchestrationDispatchCommandError({ message: "The thread is archived." });
  type Outcome = "deliver" | "fail" | "interrupt" | "refuse";
  /** Never the same bytes twice, so an id made again for a repeat would differ. */
  const distinctCrypto = Layer.sync(Crypto.Crypto, () => {
    let calls = 0;
    return Crypto.make({
      randomBytes: (size) => new Uint8Array(size).fill(++calls),
      digest: (_algorithm, data) => Effect.succeed(data),
    });
  });

  /** Each send gets the next outcome; the last one repeats. */
  const send = Effect.fn("TestSend")(function* (
    outcomes: Outcome[],
    options: { readonly reconnects?: boolean; readonly own?: Partial<StartThreadTurnInput> } = {},
  ) {
    const received: ClientOrchestrationCommand[] = [];
    const supervisor = yield* makeSupervisor([]);
    const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
    const client = {
      [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command: ClientOrchestrationCommand) =>
        Effect.gen(function* () {
          received.push(command);
          const outcome = outcomes[Math.min(received.length, outcomes.length) - 1]!;
          if (outcome === "deliver") return { sequence: 1 };
          if (outcome === "refuse") return yield* refused;
          if (options.reconnects === false)
            yield* SubscriptionRef.set(supervisor.session, Option.none());
          return yield* outcome === "fail" ? Effect.fail(lost) : Effect.interrupt;
        }),
    } as unknown as WsRpcProtocolClient;
    yield* SubscriptionRef.set(supervisor.session, Option.some({ ...session, client }));
    const fiber = yield* startThreadTurn({
      threadId: ThreadId.make("thread"),
      message: { messageId: MessageId.make("message"), role: "user", text: "hi", attachments: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      ...options.own,
    }).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.exit,
      Effect.forkChild,
    );
    for (let second = 0; second < 40; second += 1) yield* advance("1 second");
    return { exit: yield* Fiber.join(fiber), received };
  });

  it.effect("sends the same command again, so the server can tell it is a repeat", () =>
    Effect.gen(function* () {
      const ids = new Set<string | undefined>();
      for (const loss of ["fail", "interrupt"] as const) {
        const { exit, received } = yield* send([loss, loss, "deliver"]);
        ids.add(received[0]?.commandId);
        expect(exit._tag).toBe("Success");
        expect(received).toHaveLength(3);
        expect(received[1]).toEqual(received[0]);
        expect(received[2]).toEqual(received[0]);
      }
      // Two messages do get two ids.
      expect(ids.size).toBe(2);
    }).pipe(Effect.provide(distinctCrypto)),
  );

  it.effect("reports a refusal of the first copy as it is", () =>
    Effect.gen(function* () {
      const { exit, received } = yield* send(["refuse"]);
      expect(received).toHaveLength(1);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(refused);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("says it may have been sent when only the repeat is refused", () =>
    Effect.gen(function* () {
      for (const loss of ["fail", "interrupt"] as const) {
        const { exit, received } = yield* send([loss, "refuse"]);
        expect(received).toHaveLength(2);
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
        expect(error).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect((error as Error).message).toMatch(/may have been sent/);
      }
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("gives up on a connection that stays away, saying it may have been sent", () =>
    Effect.gen(function* () {
      for (const reconnects of [true, false]) {
        const { exit } = yield* send(["fail"], { reconnects });
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
        expect(error).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect((error as Error).message).toMatch(/may have been sent/);
      }
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("does not repeat a send that creates its thread, but says it may have been sent", () =>
    Effect.gen(function* () {
      const own = { bootstrap: { runSetupScript: true } };
      for (const loss of ["fail", "interrupt"] as const) {
        const { exit, received } = yield* send([loss, "deliver"], { own });
        expect(received).toHaveLength(1);
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
        expect((error as Error).message).toMatch(/may have been sent/);
        // The chat hides plain connection errors; this one has to show.
        expect(sanitizeThreadErrorMessage((error as Error).message)).not.toBeNull();
      }
      const { exit } = yield* send(["refuse"], { own });
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(refused);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );

  it.effect("leaves a send whose caller retries as it is", () =>
    Effect.gen(function* () {
      const own = { commandId: CommandId.make("outbox") };
      const { exit, received } = yield* send(["fail", "deliver"], { own });
      expect(received).toHaveLength(1);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(lost);
    }).pipe(Effect.provide(TEST_CRYPTO_LAYER)),
  );
});
