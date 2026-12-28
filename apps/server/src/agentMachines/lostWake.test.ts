/**
 * A message to a settled agent whose send got no answer. The real bridge and agent
 * service over a made-up machine that runs every message id once, on the test clock.
 */
import { EventId, ProjectId, ThreadId, type OrchestrationCommand } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { PeerError, type PeerCommand } from "./AgentMachineClient.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { makeRemoteAgentBridge, RemoteAgentBridge } from "./RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "./RemoteAgents.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "./RemoteAgentStore.ts";
import {
  makeFakePeer,
  makePeerThread,
  makeRecord,
  MemoryRemoteAgentStore,
  peerProject,
  TEST_NOW,
} from "./testFixtures.ts";

const COORDINATOR = ThreadId.make("coordinator");
const HOME = ProjectId.make("project-1");
const SETTLED = "1970-01-01T00:00:01.000Z";
const LATER = "1970-01-01T00:00:02.000Z";
type Turn = Extract<PeerCommand, { type: "thread.turn.start" }>;
type Send = RemoteAgentRecord["queuedSends"][number];

const turn = (id: string) => ({
  turnId: id as never,
  state: "completed" as const,
  requestedAt: TEST_NOW,
  startedAt: TEST_NOW,
  completedAt: TEST_NOW,
  assistantMessageId: null,
});
const settledRecord = (overrides: Partial<RemoteAgentRecord> = {}) =>
  makeRecord({ state: "settled", endedAt: SETTLED, ...overrides });
const settledThread = makePeerThread("remote-1", {
  settledAt: SETTLED,
  latestTurn: turn("turn-0"),
  latestUserMessageAt: TEST_NOW,
});
/** Someone woke it on its own machine, so a lookup there can prove a message absent. */
const awakeThread = makePeerThread("remote-1", {
  latestTurn: turn("turn-0"),
  latestUserMessageAt: TEST_NOW,
});
const lost = new PeerError({
  kind: "timeout",
  detail: "The linked machine did not answer in time.",
});

const setup = () => {
  const peer = makeFakePeer({ agentTurns: true });
  const appended: OrchestrationCommand[] = [];
  const asked: string[] = [];
  const ran: string[] = [];
  const link = {
    /** What happens to the nth start: it is `answered`, or its request or its answer is lost. */
    start: (_n: number): "answered" | "never arrives" | "answer lost" => "answered",
    /** Runs while the sender still waits for that answer. */
    meanwhile: Effect.void as Effect.Effect<unknown>,
    /** The message id that a lookup on the machine proves absent. */
    uncommitted: undefined as string | undefined,
    /** How many lists of threads it still answers. */
    lists: Number.POSITIVE_INFINITY,
  };
  /** As a real machine does through its command receipts: the same id runs once. */
  const run = ({ message }: Turn) => {
    if (ran.includes(message.messageId)) return;
    ran.push(message.messageId);
    const latestTurn = turn(`turn-${ran.length}`);
    peer.threads.set("remote-1", makePeerThread("remote-1", { latestTurn }));
    peer.details.set("remote-1", {
      messages: [
        { ...message, id: message.messageId, streaming: false, turnId: latestTurn.turnId },
        {
          id: "reply",
          role: "assistant",
          text: "Done.",
          streaming: false,
          turnId: latestTurn.turnId,
        },
      ] as never,
    });
  };
  const machines = Layer.succeed(AgentMachines, {
    ...peer.service,
    shell: (...args) =>
      Effect.suspend(() => (link.lists-- > 0 ? peer.service.shell(...args) : Effect.fail(lost))),
    thread: (...args) =>
      peer.service
        .thread(...args)
        .pipe(
          Effect.map(
            Option.map((detail) =>
              detail.page && link.uncommitted
                ? { ...detail, page: { ...detail.page, uncommittedDecision: link.uncommitted } }
                : detail,
            ),
          ),
        ),
    dispatch: (...args) =>
      Effect.gen(function* () {
        const command = args[1];
        if (command.type !== "thread.turn.start") return yield* peer.service.dispatch(...args);
        const outcome = link.start(asked.push(command.message.messageId) - 1);
        if (outcome !== "never arrives") run(command);
        yield* link.meanwhile;
        if (outcome !== "answered") return yield* lost;
        return { sequence: 1 };
      }),
  });
  const home = Layer.mergeAll(
    Layer.mock(OrchestrationEngineService)({
      latestSequence: Effect.sync(() => appended.length),
      dispatch: (command) =>
        Effect.sync(() => {
          const prior = appended.findIndex((item) => item.commandId === command.commandId);
          return { sequence: prior < 0 ? appended.push(command) : prior + 1 };
        }),
      readEvents: (after) => {
        const command = appended[after];
        return command?.type !== "thread.message.user.append"
          ? Stream.empty
          : Stream.succeed({
              sequence: after + 1,
              type: "thread.message-sent" as const,
              commandId: command.commandId,
              aggregateId: command.threadId,
              aggregateKind: "thread" as const,
              eventId: EventId.make("push-event"),
              occurredAt: command.createdAt,
              correlationId: null,
              causationEventId: null,
              metadata: { deferredTurn: true },
              payload: {
                ...command.message,
                threadId: command.threadId,
                role: "user" as const,
                createdAt: command.createdAt,
                updatedAt: command.createdAt,
                streaming: false,
                turnId: null,
              },
            });
      },
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: () =>
        Effect.succeedSome({
          ...peerProject,
          id: HOME,
          assistant: { coordinatorThreadId: COORDINATOR },
        }),
      getThreadShellById: (id) =>
        Effect.succeed(
          id === COORDINATOR
            ? Option.some(makePeerThread(COORDINATOR, { projectId: HOME }))
            : Option.none(),
        ),
    }),
    Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void }),
  );
  const layer = Layer.effect(RemoteAgentBridge, makeRemoteAgentBridge).pipe(
    Layer.provideMerge(RemoteAgentsLive),
    Layer.provideMerge(machines),
    Layer.provideMerge(MemoryRemoteAgentStore),
    Layer.provideMerge(home),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
  /** Texts that started or will start the sender's next turn: results and reports. */
  const pushes = () =>
    appended.flatMap((command) =>
      command.type === "thread.message.user.append" ? [command.message.text] : [],
    );
  const activities = (kind: string) =>
    appended.filter(
      (command) => command.type === "thread.activity.append" && command.activity.kind === kind,
    );
  return { peer, link, asked, ran, pushes, activities, layer };
};
type Harness = ReturnType<typeof setup>;

const saved = Effect.gen(function* () {
  return Option.getOrThrow(yield* (yield* RemoteAgentStore).get("remote-1"));
});
/** The coordinator's turn that gives an instruction. */
const turnAtHome = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,assistant_json,created_at,updated_at)
    VALUES ('project-1','Acme','/tmp','[]','{"coordinatorThreadId":"coordinator"}',${TEST_NOW},${TEST_NOW})`;
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at)
    VALUES ('coordinator','project-1','Acme','{}',${TEST_NOW},${TEST_NOW})`;
  yield* sql`INSERT INTO projection_thread_sessions(thread_id,status,updated_at)
    VALUES ('coordinator','ready',${TEST_NOW})`;
  yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_files_json)
    VALUES ('coordinator','turn-one','completed',${TEST_NOW},'[]')`;
  yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at)
    VALUES ('one','coordinator','turn-one','info','agent-instruction.claim','','{"target":"remote-1"}',${TEST_NOW})`;
});
/** The user answered a question of the agent, and the coordinator passes "Approved" on. */
const answeredByUser = Effect.gen(function* () {
  yield* turnAtHome;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.statuses',
    json(${`[{"id":"ship","kind":"decide","agents":["remote-1"],"decision":{"answerMessageId":"answer","openedAt":"${TEST_NOW}","answeredAt":"${TEST_NOW}"}}]`}))`;
  yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
    VALUES ('answer','coordinator','user',${"Re: Release [status:ship@0]\n\nApproved"},0,${TEST_NOW},${TEST_NOW})`;
  yield* sql`INSERT INTO projection_turns(thread_id,turn_id,pending_message_id,state,requested_at,checkpoint_files_json)
    VALUES ('coordinator','turn-two','answer','running',${TEST_NOW},'[]')`;
  yield* sql`UPDATE projection_thread_sessions SET status='running',active_turn_id='turn-two'`;
});
const settledManager = () =>
  settledRecord({
    manager: true,
    firstMessageAccepted: true,
    firstMessageId: "assignment",
    assignment: { requestId: "assignment", version: 1, action: "work", since: TEST_NOW },
  });
const seed = (h: Harness, record = settledRecord(), thread = settledThread) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60_000);
    h.peer.threads.set("remote-1", thread);
    yield* (yield* RemoteAgentStore).put(record);
  });
const send = (extra: { receiptId?: string; text?: string } = {}) =>
  Effect.gen(function* () {
    return yield* (yield* RemoteAgents).send(yield* saved, {
      text: "Look at the second part.",
      sender: { id: COORDINATOR, title: "Acme" },
      replyTo: COORDINATOR,
      runtimeMode: "approval-required",
      ...extra,
    });
  });
const poll = (minutes: number) =>
  Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    for (let at = 0; at < minutes * 60; at += 10) {
      yield* bridge.pollOnce;
      yield* TestClock.adjust("10 seconds");
    }
  });
const test = (name: string, body: (h: Harness) => Effect.Effect<void, unknown, any>) =>
  it.effect(name, () => {
    const h = setup();
    return body(h).pipe(Effect.provide(h.layer)) as Effect.Effect<void, unknown>;
  });

describe("a wake without an answer", () => {
  test("that arrived is asked about under its id, and its result comes back", (h) =>
    Effect.gen(function* () {
      yield* seed(h);
      h.link.start = (n) => (n === 0 ? "answer lost" : "answered");
      expect(yield* send()).toEqual({ queued: true });
      yield* poll(3);
      expect(h.ran).toHaveLength(1);
      expect(new Set(h.asked).size).toBe(1);
      expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
      expect(yield* saved).toMatchObject({ state: "open", endedAt: null, queuedSends: [] });
    }));

  test("that never arrived is delivered once", (h) =>
    Effect.gen(function* () {
      yield* seed(h);
      h.link.start = (n) => (n < 3 ? "never arrives" : "answered");
      yield* send();
      yield* poll(3);
      expect(h.ran).toHaveLength(1);
      expect(new Set(h.asked).size).toBe(1);
      expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
    }));

  // The machine may have the first one already: the second still waits, and each runs once.
  for (const first of ["never arrives", "answer lost"] as const)
    test(`runs before a correction that follows it: ${first}`, (h) =>
      Effect.gen(function* () {
        yield* seed(h);
        h.link.start = (n) => (n === 0 ? first : "answered");
        expect(yield* send()).toEqual({ queued: true });
        expect(yield* send({ text: "Only its first page." })).toEqual({ queued: true });
        const order = (yield* saved).queuedSends.map((item) => item.messageId);
        expect(order).toHaveLength(2);
        expect(order[0]).toBe(h.asked[0]);
        yield* poll(3);
        expect(h.ran).toEqual(order);
        expect(h.pushes()).toHaveLength(2);
      }));

  for (const texts of [
    ["One", "Two", "Three"],
    ["One", "Two", "Three", "Four"],
  ])
    test(`runs before every message that follows it: ${texts.join(", ")}`, (h) =>
      Effect.gen(function* () {
        yield* seed(h);
        h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
        for (const text of texts) expect(yield* send({ text })).toEqual({ queued: true });
        const queue = (yield* saved).queuedSends;
        expect(queue.map((item) => item.text)).toEqual(texts);
        yield* poll(5);
        expect(h.ran).toEqual(queue.map((item) => item.messageId));
        expect((yield* saved).queuedSends).toEqual([]);
      }));

  // The last answer is the same one again, which finds the first still waiting.
  for (const texts of [
    ["One", "Two", "Approved", "Three"],
    ["One", "Two", "Approved", "Three", "Approved"],
    ["One", "Approved", "Three", "Four"],
  ])
    test(`and a user's answer do not drop each other: ${texts.join(", ")}`, (h) =>
      Effect.gen(function* () {
        yield* answeredByUser;
        yield* seed(h, settledManager());
        h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
        for (const text of texts) expect(yield* send({ text })).not.toHaveProperty("dropped");
        const queue = (yield* saved).queuedSends;
        expect(queue.map((item) => item.text)).toEqual([...new Set(texts)]);
        yield* poll(5);
        // The newer work ended the assignment that the answer belongs to, and both hear so.
        expect(h.ran).toEqual(queue.filter((item) => !item.decision).map((item) => item.messageId));
        expect(h.pushes().filter((text) => text.includes("assignment changed"))).toHaveLength(1);
        expect(h.activities("user-message.undelivered")).toHaveLength(1);
        expect(h.activities("agent-send.dropped")).toEqual([]);
        expect((yield* saved).queuedSends).toEqual([]);
      }));

  test("waits with one notice while its machine is gone, and goes out when it is back", (h) =>
    Effect.gen(function* () {
      yield* seed(h);
      h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
      yield* send();
      h.peer.state.reachable = false;
      yield* poll(40);
      expect(h.activities("agent.machine.waiting")).toHaveLength(1);
      expect((yield* saved).waitId).toBeTruthy();
      expect((yield* saved).queuedSends).toHaveLength(1);
      expect(h.pushes()).toEqual([]);
      h.peer.state.reachable = true;
      yield* poll(3);
      expect(h.ran).toHaveLength(1);
    }));

  for (const [name, thread] of [
    ["is idle again", {}],
    ["awaits the user", { hasPendingUserInput: true }],
  ] as const)
    test(`to an agent that someone woke on its own machine and that ${name}`, (h) =>
      Effect.gen(function* () {
        const live = makePeerThread("remote-1", { latestTurn: turn("turn-0"), ...thread });
        yield* seed(h, settledRecord(), live);
        h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
        expect(yield* send()).toEqual({ queued: true });
        h.peer.threads.set("remote-1", { ...live, hasPendingUserInput: false });
        yield* poll(3);
        expect(h.ran).toHaveLength(1);
        expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
      }));

  test("queued because the settled agent awaits the user goes out after the answer", (h) =>
    Effect.gen(function* () {
      yield* seed(h, settledRecord(), { ...settledThread, hasPendingUserInput: true });
      expect(yield* send()).toEqual({ queued: true });
      h.peer.threads.set("remote-1", settledThread);
      yield* poll(3);
      expect(h.ran).toHaveLength(1);
      expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
    }));

  test("keeps each of several that the settled agent could not take yet", (h) =>
    Effect.gen(function* () {
      yield* seed(h, settledRecord(), { ...settledThread, hasPendingUserInput: true });
      for (const text of ["One", "Two"]) expect(yield* send({ text })).toEqual({ queued: true });
      const order = (yield* saved).queuedSends.map((item) => item.messageId);
      h.peer.threads.set("remote-1", settledThread);
      yield* poll(3);
      expect(h.ran).toHaveLength(2);
      expect(h.ran).toEqual(order);
    }));

  test("replaces what waited through the settle, and says so", (h) =>
    Effect.gen(function* () {
      const old: Send = {
        messageId: "cp-remote-send:remote-1:old",
        text: "Old work",
        replyTo: COORDINATOR,
        sender: { id: COORDINATOR, title: "Acme" },
        queuedAt: TEST_NOW,
      };
      yield* seed(h, settledRecord({ queuedSends: [old] }));
      h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
      expect(yield* send()).toEqual({ queued: true, dropped: ["Old work"] });
      yield* send({ text: "Two" });
      yield* send({ text: "Three" });
      yield* poll(3);
      expect(h.ran).toHaveLength(3);
      expect(h.ran).not.toContain(old.messageId);
      expect(h.activities("agent-send.dropped")).toHaveLength(1);
    }));

  for (const [name, change] of [
    ["settles", { state: "settled", endedAt: LATER }],
    ["archives", { state: "settled", endedAt: LATER, archiveConfirmed: true }],
    ["stops", { stoppingAt: LATER }],
  ] as const)
    test(`does not reopen an agent that the user ${name} meanwhile, and tells the sender`, (h) =>
      Effect.gen(function* () {
        yield* seed(h);
        const store = yield* RemoteAgentStore;
        h.link.start = () => "never arrives";
        h.link.meanwhile = store
          .update("remote-1", (record) => ({ ...record, ...change }))
          .pipe(Effect.orDie);
        const error = yield* Effect.flip(send());
        expect(error).toMatchObject({ detail: expect.stringContaining("did not answer in time") });
        const record = yield* saved;
        expect(record).toMatchObject({ state: "settled", ...change });
        expect(record.queuedSends).toEqual([]);
      }));
});

describe("a machine that answers reads but never takes the message", () => {
  test("ends a wake with one notice after five minutes, and no more attempts", (h) =>
    Effect.gen(function* () {
      yield* seed(h);
      h.link.start = () => "never arrives";
      yield* send();
      yield* poll(4);
      expect(h.pushes()).toEqual([]);
      yield* poll(3);
      const tries = h.asked.length;
      expect(new Set(h.asked).size).toBe(1);
      expect(h.pushes()).toEqual([expect.stringMatching(/may or may not have arrived/)]);
      expect((yield* saved).queuedSends).toEqual([]);
      yield* poll(30);
      expect(h.asked).toHaveLength(tries);
      expect(h.pushes()).toHaveLength(1);
    }));

  test("ends an instruction too, although each check proves it did not arrive", (h) =>
    Effect.gen(function* () {
      yield* turnAtHome;
      yield* seed(h, settledRecord(), awakeThread);
      const messageId = "cp-remote-send:remote-1:instruction-one";
      h.link.uncommitted = messageId;
      h.link.start = () => "never arrives";
      yield* send({ receiptId: "instruction-one" });
      yield* poll(12);
      expect(new Set(h.asked)).toEqual(new Set([messageId]));
      expect(h.asked.length).toBeGreaterThan(2);
      expect(h.pushes()).toEqual([expect.stringMatching(/may or may not have arrived/)]);
      expect((yield* saved).queuedSends).toEqual([]);
    }));

  test("never says that nothing was sent after an attempt that left no trace", (h) =>
    Effect.gen(function* () {
      yield* turnAtHome;
      yield* seed(h, settledRecord(), awakeThread);
      const messageId = "cp-remote-send:remote-1:instruction-one";
      h.link.uncommitted = messageId;
      h.link.start = () => "never arrives";
      yield* send({ receiptId: "instruction-one" });
      yield* poll(0.1);
      expect((yield* saved).queuedSends).toMatchObject([{ messageId }]);
      expect((yield* saved).queuedSends[0]!.baselineTurnId).toBeUndefined();
      // From here on each poll gets its list, and the check before a send gets nothing.
      for (let step = 0; step < 48; step++) {
        h.link.lists = 1;
        yield* poll(0.1);
      }
      expect(h.asked).toEqual([messageId]);
      expect(h.pushes()).toEqual([expect.stringMatching(/may or may not have arrived/)]);
      expect(h.pushes()[0]).not.toContain("not sent");
    }));

  // A Stop and a lost thread are reported to the sender, and noted in the activities. The
  // other two are only noted.
  for (const [name, reports, end] of [
    [
      "stopped",
      1,
      () =>
        Effect.flatMap(RemoteAgents, (remote) =>
          Effect.flatMap(saved, (record) => remote.stop(record, { archive: false })),
        ),
    ],
    [
      "settled on its machine",
      0,
      (h) =>
        Effect.sync(() =>
          h.peer.threads.set("remote-1", { ...awakeThread, settledAt: "1970-01-01T00:01:05.000Z" }),
        ),
    ],
    ["gone from its machine", 1, (h) => Effect.sync(() => h.peer.threads.delete("remote-1"))],
    [
      "dismissed",
      0,
      () =>
        Effect.flatMap(RemoteAgentStore, (store) =>
          store.update("remote-1", (record) => ({
            ...record,
            state: "lost" as const,
            endedAt: LATER,
          })),
        ),
    ],
  ] satisfies ReadonlyArray<[string, number, (h: Harness) => Effect.Effect<unknown, unknown, any>]>)
    test(`leaves it open after such an attempt when the agent is ${name}`, (h) =>
      Effect.gen(function* () {
        yield* turnAtHome;
        yield* seed(h, settledRecord(), awakeThread);
        h.link.uncommitted = "cp-remote-send:remote-1:instruction-one";
        h.link.start = () => "never arrives";
        yield* send({ receiptId: "instruction-one" });
        yield* poll(0.1);
        expect((yield* saved).queuedSends[0]!.baselineTurnId).toBeUndefined();
        yield* end(h);
        yield* poll(3);
        expect(h.asked).toHaveLength(1);
        expect(h.activities("agent-send.dropped")).toEqual([]);
        expect(h.pushes()).toEqual(
          Array.from({ length: reports }, () => expect.stringContaining("may have arrived")),
        );
        expect(h.activities("agent-send.failed")).toMatchObject([
          { activity: { summary: "A message to Pricing may not have arrived" } },
        ]);
        expect((yield* saved).queuedSends).toEqual([]);
      }));

  test("a newer message does not call such an attempt dropped", (h) =>
    Effect.gen(function* () {
      yield* turnAtHome;
      yield* seed(h, settledRecord(), awakeThread);
      const messageId = "cp-remote-send:remote-1:instruction-one";
      h.link.uncommitted = messageId;
      h.link.start = (n) => (n === 0 ? "never arrives" : "answered");
      yield* send({ receiptId: "instruction-one" });
      yield* poll(0.1);
      const untried: Send = {
        messageId: "cp-remote-send:remote-1:untried",
        text: "Never tried",
        replyTo: COORDINATOR,
        sender: { id: COORDINATOR, title: "Acme" },
        queuedAt: TEST_NOW,
      };
      yield* (yield* RemoteAgentStore).update("remote-1", (record) => ({
        ...record,
        queuedSends: [...record.queuedSends, untried],
      }));
      h.peer.threads.set("remote-1", { ...awakeThread, settledAt: "1970-01-01T00:01:05.000Z" });
      expect(yield* send({ text: "Newer" })).toMatchObject({ dropped: ["Never tried"] });
      yield* poll(3);
      expect(h.ran).toHaveLength(1);
      expect(h.ran).not.toContain(messageId);
      expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
      expect(h.activities("agent-send.failed")).toMatchObject([
        {
          activity: {
            summary: "A message to Pricing may not have arrived",
            payload: { messageId, detail: expect.stringContaining("it may have arrived") },
          },
        },
      ]);
      expect(h.activities("agent-send.dropped")).toMatchObject([
        { activity: { payload: { messageId: untried.messageId } } },
      ]);
      expect((yield* saved).queuedSends).toEqual([]);
    }));

  test("a message that did arrive is recognised instead of reported as doubtful", (h) =>
    Effect.gen(function* () {
      yield* seed(h);
      h.link.start = () => "answer lost";
      yield* send();
      yield* poll(12);
      expect(h.ran).toHaveLength(1);
      expect(h.pushes()).toEqual([expect.stringContaining("Done.")]);
      expect((yield* saved).queuedSends).toEqual([]);
    }));

  for (const [name, queuedAt, says, not] of [
    ["says that nothing was sent", TEST_NOW, "It was not sent.", "may have arrived"],
    // Before this server started, so it does not know every attempt.
    ["leaves open", "1969-12-31T00:00:00.000Z", "may or may not have arrived", "not sent"],
  ] as const)
    test(`${name} when only the check before the send got no answer, queued ${queuedAt}`, (h) =>
      Effect.gen(function* () {
        const waiting: Send = {
          messageId: "cp-remote-send:remote-1:waiting",
          text: "Next part",
          replyTo: COORDINATOR,
          sender: { id: COORDINATOR, title: "Acme" },
          queuedAt,
        };
        yield* seed(
          h,
          makeRecord({
            queuedSends: [waiting],
            resumeCheckpoint: { root: "/work/acme", branch: "main", commit: "a".repeat(40) },
          }),
          { ...settledThread, settledAt: null },
        );
        h.peer.state.workspaceTimeouts = Number.POSITIVE_INFINITY;
        yield* poll(8);
        expect(h.asked).toEqual([]);
        expect(h.pushes()).toEqual([expect.stringContaining(says)]);
        expect(h.pushes()[0]).not.toContain(not);
      }));
});
