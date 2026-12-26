import { ProjectId, ThreadId, type OrchestrationCommand } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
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
import { formatPeerAnswer } from "../orchestration/agentPeers.ts";
import { PeerError } from "./AgentMachineClient.ts";
import { AgentMachines } from "./AgentMachines.ts";
import { makeRemoteAgentBridge, RemoteAgentBridge } from "./RemoteAgentBridge.ts";
import { RemoteAgents, RemoteAgentsLive } from "./RemoteAgents.ts";
import { RemoteAgentStore, type RemoteAgentRecord } from "./RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  TEST_NOW,
  makeFakePeer,
  makePeerThread,
  makeRecord,
} from "./testFixtures.ts";

const COORDINATOR = ThreadId.make("coordinator");
const HOME = ProjectId.make("project-1");
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(minutes * 60_000));
const instructionId = (claim: string) => `cp-remote-send:remote-1:instruction-${claim}`;
type Send = RemoteAgentRecord["queuedSends"][number];

const instruction = (claim: string, minute = 0): Send => ({
  messageId: instructionId(claim),
  text: `Do ${claim}`,
  replyTo: COORDINATOR,
  sender: { id: COORDINATOR, title: "Acme" },
  queuedAt: at(minute),
});
/** The user's own answer to a decision, passed on by the coordinator that asked for it. */
const userAnswer = (minute = 0): Send => ({
  messageId: "cp-remote-send:remote-1:user-answer",
  text: "Use the second design",
  replyTo: COORDINATOR,
  sender: { id: COORDINATOR, title: "Acme" },
  queuedAt: at(minute),
  decision: {
    machine: "mini",
    project: "peer-project",
    created: at(0),
    peerCreated: TEST_NOW,
    answer: "answer",
    opened: TEST_NOW,
    status: "design",
    assignment: "root",
    version: 1,
  },
});
const report = (name: string, minute = 0): Send => ({
  messageId: `cp-remote-send:remote-1:peer:${name}`,
  text: `Report ${name}`,
  replyTo: "worker",
  sender: { id: "worker", title: "Worker" },
  queuedAt: at(minute),
  noResult: true,
});
const idleTurn = (minute = 0) => ({
  turnId: "turn-0" as never,
  state: "completed" as const,
  requestedAt: at(minute),
  startedAt: at(minute),
  completedAt: at(minute),
  assistantMessageId: null,
});

/**
 * One home with a real receipt and claim database, so the refusal rules run as
 * shipped. `failAppend` breaks the notice, as a crash between the two steps would.
 */
const setup = () => {
  const peer = makeFakePeer();
  const appended: OrchestrationCommand[] = [];
  const control = { failAppend: false, refuse: new Map<string, PeerError>() };
  const machines = Layer.succeed(AgentMachines, {
    ...peer.service,
    dispatch: (...args) => {
      const error =
        args[1].type === "thread.turn.start"
          ? control.refuse.get(args[1].message.messageId)
          : undefined;
      return error ? Effect.fail(error) : peer.service.dispatch(...args);
    },
  });
  const threads = new Map(
    ["coordinator", "worker"].map((id) => [id, makePeerThread(id, { projectId: HOME })]),
  );
  const home = Layer.mergeAll(
    Layer.mock(OrchestrationEngineService)({
      latestSequence: Effect.sync(() => appended.length),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (
            control.failAppend &&
            (command.type === "thread.message.user.append" ||
              (command.type === "thread.activity.append" &&
                command.activity.kind === "user-message.undelivered"))
          )
            return yield* Effect.die("server stopped");
          const prior = appended.findIndex((item) => item.commandId === command.commandId);
          if (prior >= 0) return { sequence: prior + 1 };
          appended.push(command);
          return { sequence: appended.length };
        }),
      readEvents: () => Stream.empty,
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getProjectShellById: () =>
        Effect.succeed(
          Option.some({
            id: HOME,
            title: "Acme",
            workspaceRoot: "/work/acme",
            defaultModelSelection: null,
            assistant: { coordinatorThreadId: COORDINATOR },
            scripts: [],
            createdAt: TEST_NOW,
            updatedAt: TEST_NOW,
          }),
        ),
      getThreadShellById: (id) => Effect.succeed(Option.fromNullishOr(threads.get(id))),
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
  const notices = () =>
    appended.flatMap((command) => (command.type === "thread.message.user.append" ? [command] : []));
  const started = () =>
    peer.commands.flatMap((command) =>
      command.type === "thread.turn.start" ? [command.message.messageId] : [],
    );
  return { peer, control, appended, notices, started, layer, threads };
};

const seed = (
  h: ReturnType<typeof setup>,
  queuedSends: readonly Send[],
  claims: Readonly<Record<string, string>>,
  options: { idleSince?: number; now?: number; record?: Partial<RemoteAgentRecord> } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* RemoteAgentStore;
    yield* TestClock.setTime((options.now ?? 0) * 60_000);
    yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,assistant_json,created_at,updated_at)
      VALUES ('project-1','Acme','/tmp','[]','{"coordinatorThreadId":"coordinator"}',${TEST_NOW},${TEST_NOW})`;
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,created_at,updated_at)
      VALUES ('coordinator','project-1','Acme','{}',${TEST_NOW},${TEST_NOW})`;
    yield* sql`INSERT INTO projection_thread_sessions(thread_id,status,updated_at)
      VALUES ('coordinator','ready',${TEST_NOW})`;
    for (const [claim, state] of Object.entries(claims)) {
      yield* sql`INSERT INTO projection_turns(thread_id,turn_id,state,requested_at,checkpoint_status,checkpoint_files_json)
        VALUES ('coordinator',${"turn-" + claim},${state},${TEST_NOW},${state === "error" ? "error" : null},'[]')`;
      yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,turn_id,tone,kind,summary,payload_json,created_at)
        VALUES (${claim},'coordinator',${"turn-" + claim},'info','agent-instruction.claim','','{"target":"remote-1"}',${TEST_NOW})`;
    }
    h.peer.threads.set(
      "remote-1",
      makePeerThread("remote-1", {
        latestTurn: idleTurn(options.idleSince),
        latestUserMessageAt: at(options.idleSince ?? 0),
      }),
    );
    yield* store.put(
      makeRecord({ createdAt: at(0), peerCreatedAt: TEST_NOW, queuedSends, ...options.record }),
    );
  });

const queue = Effect.gen(function* () {
  const store = yield* RemoteAgentStore;
  return Option.getOrThrow(yield* store.get("remote-1"));
});
/** Ends the request in flight as a finished turn would, so the queue can go on. */
const finish = Effect.gen(function* () {
  const store = yield* RemoteAgentStore;
  yield* store.update("remote-1", (record) => ({ ...record, inFlight: null }));
});

describe("a finally refused message leaves the queue", () => {
  for (const state of ["error", "interrupted"] as const)
    it.effect(`delivers what waits behind an instruction whose turn ended as ${state}`, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        yield* seed(h, [instruction("one"), instruction("two"), report("r")], {
          one: state,
          two: "completed",
        });
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([instructionId("two")]);
        yield* finish;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([instructionId("two"), report("r").messageId]);
        expect(h.notices()).toHaveLength(1);
        expect(h.notices()[0]).toMatchObject({
          threadId: COORDINATOR,
          message: {
            text: expect.stringMatching(/did not run[^]*Do one[^]*in order[^]*Do two/),
          },
        });
        // It provably never ran, so its claim is released: it no longer uses up
        // the instruction limit, and the same instruction can go out again.
        expect(h.appended.map((command) => command.commandId)).toContain(
          "cp-instruction-refused:one",
        );
        expect((yield* queue).queuedSends).toEqual([]);
      }).pipe(Effect.provide(h.layer));
    });

  it.effect("reports an instruction whose turn was undone, and goes on", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const sql = yield* SqlClient.SqlClient;
      // Undoing the turn removed its claim.
      yield* seed(h, [instruction("one"), instruction("two")], { two: "completed" });
      yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
        VALUES ('undone','thread','coordinator',1,'thread.reverted',${TEST_NOW},'user','{"threadId":"coordinator","turnCount":0}','{}')`;
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.started()).toEqual([instructionId("two")]);
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]).toMatchObject({
        message: {
          text: expect.stringMatching(/did not run[^]*was undone[^]*Do one[^]*in order[^]*Do two/),
        },
      });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("tells the sender once about every refused message, across a crash", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* seed(h, [instruction("one"), instruction("two"), report("r")], {
        one: "error",
        two: "error",
      });
      h.control.failAppend = true;
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toEqual([]);
      // The failure is recorded and blocks nothing while its notice is owed.
      expect((yield* queue).queuedSends.filter((send) => send.failure)).toHaveLength(2);
      expect(h.started()).toEqual([report("r").messageId]);
      h.control.failAppend = false;
      const restarted = yield* makeRemoteAgentBridge;
      yield* restarted.pollOnce;
      yield* restarted.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]!.message.text).toMatch(/Do one[^]*Do two/);
      expect((yield* queue).queuedSends).toEqual([]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("repeats nothing when the notice landed but the removal did not", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const store = yield* RemoteAgentStore;
      yield* seed(h, [instruction("one")], { one: "error" });
      yield* bridge.pollOnce;
      const failed = (yield* queue).queuedSends;
      expect(failed).toMatchObject([{ superseded: true, failure: { reason: expect.any(String) } }]);
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      yield* store.update("remote-1", (record) => ({ ...record, queuedSends: failed }));
      const restarted = yield* makeRemoteAgentBridge;
      yield* restarted.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect((yield* queue).queuedSends).toEqual([]);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("a blocked queue outdates its instructions", () => {
  const ids = { one: "error", two: "completed", three: "completed" };
  it.effect(
    "fails instructions that waited over 15 minutes and keeps newer ones and reports",
    () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        yield* seed(
          h,
          [instruction("one", 1), instruction("two", 2), report("r", 2), instruction("three", 18)],
          ids,
          { idleSince: 0, now: 20 },
        );
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(h.notices()).toHaveLength(1);
        expect(h.notices()[0]!.message.text).toMatch(/Do one[^]*Do two[^]*in order[^]*Do three/);
        yield* finish;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([report("r").messageId, instructionId("three")]);
      }).pipe(Effect.provide(h.layer));
    },
  );

  for (const [name, options] of [
    ["the agent was busy until recently", { idleSince: 10, now: 20 }],
    ["the block was shorter", { idleSince: 0, now: 14 }],
    ["its machine was away", { idleSince: 0, now: 40, record: { unreachableSince: at(5) } }],
  ] as const)
    it.effect(`keeps them when ${name}`, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        yield* seed(h, [instruction("one"), instruction("two")], ids, options);
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([instructionId("two")]);
      }).pipe(Effect.provide(h.layer));
    });
});

describe("a message written by the user", () => {
  const shown = (h: ReturnType<typeof setup>) =>
    h.appended.flatMap((command) =>
      command.type === "thread.activity.append" &&
      command.activity.kind === "user-message.undelivered"
        ? [command]
        : [],
    );

  it.effect("is never dropped by its age", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const answer = userAnswer(1);
      yield* seed(
        h,
        [instruction("one", 1), instruction("two", 1), answer],
        { one: "error", two: "completed" },
        { idleSince: 0, now: 3 * 24 * 60 },
      );
      yield* bridge.pollOnce;
      // The instruction is outdated. The user's answer keeps its place, now first.
      expect((yield* queue).queuedSends.filter((send) => !send.failure)).toEqual([answer]);
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]!.message.text).toMatch(
        /Do one[^]*Do two[^]*in order[^]*Use the second design/,
      );
    }).pipe(Effect.provide(h.layer));
  });

  for (const [name, end] of [
    ["the agent has another manager", { record: { creatorThreadId: "manager-2" } }],
    ["the agent's thread is gone", { gone: true }],
    ["the agent was stopped", { stop: { archive: false } }],
    ["the agent was stopped and archived", { stop: { archive: true } }],
    ["the agent's thread is gone and it may have arrived", { gone: true, attempted: true }],
  ] as const)
    it.effect(`shows the user what happened to it when ${name}`, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        const remote = yield* RemoteAgents;
        const attempted = "attempted" in end;
        yield* seed(
          h,
          [{ ...userAnswer(), ...(attempted ? { baselineTurnId: "turn-0" } : {}) }],
          {},
          "record" in end ? { record: end.record } : {},
        );
        const headline = `Your message to ${(yield* queue).title} ${
          attempted ? "may not have arrived" : "was not delivered"
        }`;
        if ("gone" in end) h.peer.threads.delete("remote-1");
        if ("stop" in end) yield* remote.stop(yield* queue, end.stop);
        h.control.failAppend = true;
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(shown(h)).toEqual([]);
        h.control.failAppend = false;
        const restarted = yield* makeRemoteAgentBridge;
        yield* restarted.pollOnce;
        yield* restarted.pollOnce;
        expect(shown(h)).toHaveLength(1);
        expect(shown(h)[0]).toMatchObject({
          threadId: COORDINATOR,
          activity: {
            tone: "error",
            summary: headline,
            payload: { detail: expect.stringContaining("Use the second design") },
          },
        });
        // Clients show the detail in place of the summary, so it has to say the same.
        expect(shown(h)[0]!.activity.payload).toMatchObject({
          detail: expect.stringMatching(new RegExp(`^${headline}\\. \\S`)),
        });
        expect((yield* queue).queuedSends).toEqual([]);
      }).pipe(Effect.provide(h.layer));
    });
});

describe("the notice about dropped instructions", () => {
  it.effect("shows enough of each one to decide, and says that none of them ran", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const long =
        "Compare the two layouts. " + "Detail. ".repeat(150) + "Do not change the header.";
      const huge = "Start here. " + "x".repeat(5_000);
      yield* seed(
        h,
        [
          instruction("one", 1),
          { ...instruction("two", 2), text: long },
          { ...instruction("three", 3), text: huge },
        ],
        { one: "error", two: "completed", three: "completed" },
        { idleSince: 0, now: 60 },
      );
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      const text = h.notices()[0]!.message.text;
      expect(text).toContain("None of these 3 messages ran");
      expect(text).toContain("Do one");
      expect(text).toContain(long);
      expect(text).toMatch(/Start here[^]*3,012 more characters/);
      expect(text).toContain(at(2));
      expect(h.started()).toEqual([]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("quotes a peer's answer as its sender wrote it", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const answer = {
        ...report("answer"),
        text: formatPeerAnswer({
          senderTitle: "Worker",
          senderThreadId: "worker",
          question: "Which branch?",
          message: "The release branch.",
        }),
      };
      yield* seed(h, [answer], {});
      h.control.refuse.set(
        answer.messageId,
        new PeerError({ kind: "turn-refused", detail: "Rejected there." }),
      );
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      const text = h.notices()[0]!.message.text;
      expect(text).toContain("The release branch.");
      expect(text).not.toContain("Answer from agent");
      expect(text).not.toContain("cannot be answered");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("never says that an attempt nobody can confirm did not run", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* seed(h, [{ ...instruction("one"), baselineTurnId: "turn-0" }, instruction("two")], {
        one: "completed",
        two: "error",
      });
      h.peer.details.set("remote-1", { messages: [] });
      yield* bridge.pollOnce;
      yield* TestClock.adjust("6 minutes");
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]!.message.text).toMatch(
        /This message did not run[^]*Do two[^]*may have arrived[^]*Do one/,
      );
    }).pipe(Effect.provide(h.layer));
  });
});

it.effect("an unanswered attempt stays uncertain when the agent gets another manager", () => {
  const h = setup();
  return Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    yield* seed(
      h,
      [{ ...instruction("one"), baselineTurnId: "turn-0" }],
      { one: "completed" },
      { record: { creatorThreadId: "manager-2" } },
    );
    yield* bridge.pollOnce;
    yield* bridge.pollOnce;
    expect(h.notices()).toHaveLength(1);
    expect(h.notices()[0]!.message.text).toMatch(/may have arrived[^]*another manager[^]*Do one/);
    expect(h.notices()[0]!.message.text).not.toContain("did not run");
  }).pipe(Effect.provide(h.layer));
});

describe("a temporary refusal keeps its place", () => {
  for (const [name, change] of [
    ["the coordinator awaits approval", "UPDATE projection_threads SET pending_approval_count=1"],
    ["the coordinator awaits input", "UPDATE projection_threads SET pending_user_input_count=1"],
    [
      "the coordinator was stopped later",
      "UPDATE projection_thread_sessions SET status='interrupted'",
    ],
    [
      "the Project is archived",
      "UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.archivedAt','now')",
    ],
  ] as const)
    it.effect(name, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        const sql = yield* SqlClient.SqlClient;
        const sends = [instruction("one"), instruction("two")];
        yield* seed(h, sends, { one: "completed", two: "completed" });
        yield* sql.unsafe(change);
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect((yield* queue).queuedSends).toEqual(sends);
        expect(h.started()).toEqual([]);
        expect(h.notices()).toEqual([]);
      }).pipe(Effect.provide(h.layer));
    });

  it.effect("a Stop or approval that lands on the agent's machine during the send", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* seed(h, [instruction("one"), instruction("two")], {
        one: "completed",
        two: "completed",
      });
      h.control.refuse.set(
        instructionId("one"),
        new PeerError({ kind: "deferred", detail: "The agent was stopped. Nothing was sent." }),
      );
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect((yield* queue).queuedSends).toHaveLength(2);
      expect(h.notices()).toEqual([]);
      h.control.refuse.clear();
      yield* bridge.pollOnce;
      expect(h.started()).toEqual([instructionId("one")]);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("other queue heads that can never start", () => {
  for (const [name, head] of [
    ["an instruction", instruction("one")],
    ["a report", report("one")],
    ["a plain follow-up", { ...instruction("one"), messageId: "cp-remote-send:remote-1:plain" }],
  ] as const)
    it.effect(`${name} the agent's machine recorded as rejected`, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        yield* seed(h, [head, report("next")], { one: "completed" });
        h.control.refuse.set(
          head.messageId,
          new PeerError({ kind: "turn-refused", detail: "Rejected there." }),
        );
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([report("next").messageId]);
        expect(h.notices()).toHaveLength(1);
        expect(h.notices()[0]).toMatchObject({
          threadId: head.replyTo,
          message: { text: expect.stringContaining("Rejected there.") },
        });
      }).pipe(Effect.provide(h.layer));
    });

  it.effect("an attempt nobody can confirm is reported as uncertain, never as undelivered", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* seed(h, [{ ...instruction("one"), baselineTurnId: "turn-0" }, report("next")], {
        one: "completed",
      });
      h.peer.details.set("remote-1", { messages: [] });
      yield* bridge.pollOnce;
      expect(h.notices()).toEqual([]);
      yield* TestClock.adjust("6 minutes");
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]!.message.text).toMatch(/may or may not have arrived/);
      // It may have run, so its claim stays and the same instruction cannot go out again.
      const recorded = h.appended.map((command) => command.commandId);
      expect(recorded).toContain(`cp-queued-failed:${instructionId("one")}`);
      expect(recorded).not.toContain("cp-instruction-refused:one");
      expect(h.started()).toEqual([report("next").messageId]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("tells the sender when the agent's thread is gone", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      yield* seed(h, [instruction("one")], { one: "completed" });
      h.peer.threads.delete("remote-1");
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect((yield* queue).queuedSends).toEqual([]);
    }).pipe(Effect.provide(h.layer));
  });
});

/** Every message the linked agent's machine answers with an error that explains nothing. */
const brokenAt = (h: ReturnType<typeof setup>, id: string) =>
  h.control.refuse.set(id, new PeerError({ kind: "rejected", detail: "HTTP 500." }));
const result = (name: string, minute = 0): Send => ({
  messageId: `cp-remote-send:remote-1:result:${name}`,
  text: `Result ${name}`,
  replyTo: COORDINATOR,
  sender: { id: "worker", title: "Worker" },
  queuedAt: at(minute),
});
const activities = (h: ReturnType<typeof setup>, kind: string) =>
  h.appended.flatMap((command) =>
    command.type === "thread.activity.append" && command.activity.kind === kind ? [command] : [],
  );
const pollFor = (minutes: number) =>
  Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    for (let minute = 0; minute < minutes; minute++) {
      yield* bridge.pollOnce;
      yield* TestClock.adjust("1 minute");
    }
    yield* bridge.pollOnce;
  });

describe("a head nobody can explain", () => {
  it.effect("a manager's result is kept, shown once as waiting, and lets others pass", () => {
    const h = setup();
    return Effect.gen(function* () {
      const store = yield* RemoteAgentStore;
      yield* seed(h, [result("r"), report("next")], {}, { record: { manager: true } });
      const thread = h.peer.threads.get("remote-1")!;
      h.peer.threads.set("remote-1", { ...thread, pinnedAt: TEST_NOW });
      brokenAt(h, result("r").messageId);
      yield* pollFor(8);
      expect(h.started()).toEqual([report("next").messageId]);
      yield* finish;
      yield* pollFor(60);
      expect((yield* queue).queuedSends.map((send) => send.messageId)).toEqual([
        result("r").messageId,
      ]);
      expect((yield* queue).queuedSends[0]!.failure).toBeUndefined();
      expect(activities(h, "agent-send.waiting")).toHaveLength(1);
      expect(h.notices()).toEqual([]);
      h.control.refuse.clear();
      yield* pollFor(1);
      expect(h.started()).toContain(result("r").messageId);
      yield* store.list;
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("a user's answer nobody can confirm is kept and shown once in their chat", () => {
    const h = setup();
    return Effect.gen(function* () {
      const answer = { ...userAnswer(), baselineTurnId: "turn-0" };
      yield* seed(
        h,
        [answer, report("next")],
        {},
        {
          record: {
            manager: true,
            firstMessageAccepted: true,
            firstMessageId: "root",
            assignment: { version: 1, requestId: "root", action: "Design", since: at(0) },
          },
        },
      );
      h.peer.details.set("remote-1", { messages: [] });
      yield* pollFor(8);
      expect(h.started()).toEqual([report("next").messageId]);
      yield* finish;
      yield* pollFor(60);
      expect((yield* queue).queuedSends).toEqual([answer]);
      expect(activities(h, "user-message.waiting")).toHaveLength(1);
      expect(activities(h, "user-message.undelivered")).toEqual([]);
      expect(h.notices()).toEqual([]);
      expect(h.started()).toEqual([report("next").messageId]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("the clock starts again after a clear answer in between", () => {
    const h = setup();
    return Effect.gen(function* () {
      yield* seed(h, [report("r")], {});
      brokenAt(h, report("r").messageId);
      yield* pollFor(4);
      const idle = h.peer.threads.get("remote-1")!;
      h.peer.threads.set("remote-1", { ...idle, hasPendingApprovals: true });
      yield* pollFor(4);
      h.peer.threads.set("remote-1", idle);
      yield* pollFor(4);
      expect(h.notices()).toEqual([]);
      yield* pollFor(3);
      expect(h.notices()).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("every message Control Plane gave up on", () => {
  it.effect("is recorded once in its sender's thread, before it leaves the queue", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const answer = report("answer");
      yield* seed(h, [answer], {});
      h.control.refuse.set(
        answer.messageId,
        new PeerError({ kind: "turn-refused", detail: "Rejected there." }),
      );
      h.control.failAppend = true;
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      h.control.failAppend = false;
      const restarted = yield* makeRemoteAgentBridge;
      yield* restarted.pollOnce;
      yield* restarted.pollOnce;
      const id = `cp-queued-failed:${answer.messageId}`;
      expect(activities(h, "agent-send.failed")).toMatchObject([
        {
          commandId: id,
          threadId: "worker",
          activity: {
            id,
            payload: { messageId: answer.messageId, agentThreadId: "remote-1" },
          },
        },
      ]);
      expect((yield* queue).queuedSends).toEqual([]);
      expect(h.notices()).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("a Stop reports what may have arrived as unknown, never as dropped", () => {
    const h = setup();
    return Effect.gen(function* () {
      const bridge = yield* RemoteAgentBridge;
      const remote = yield* RemoteAgents;
      yield* seed(h, [{ ...instruction("one"), baselineTurnId: "turn-0" }, instruction("two")], {
        one: "completed",
        two: "completed",
      });
      yield* remote.stop(yield* queue, { archive: false });
      yield* bridge.pollOnce;
      yield* bridge.pollOnce;
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]!.message.text).toMatch(
        /did not run[^]*Do two[^]*Unknown delivery[^]*Do one/,
      );
      expect(activities(h, "agent-send.dropped")).toEqual([]);
      expect(activities(h, "agent-send.failed")).toHaveLength(2);
      expect(h.started()).toEqual([]);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("time that does not count toward the 15 minutes", () => {
  const cases = {
    "the coordinator's approval": (sql: SqlClient.SqlClient) => sql`
      INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES ('answered','coordinator','info','approval.resolved','','{}',${at(30)})`,
    "a Stop of the coordinator": (sql: SqlClient.SqlClient) => sql`
      INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES ('halt','thread','coordinator',1,'thread.session-stop-requested',${at(1)},'user','{}','{}'),
             ('again','thread','coordinator',2,'thread.turn-start-requested',${at(30)},'user','{}','{}')`,
    "the archived Project": (sql: SqlClient.SqlClient) => sql`
      INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json)
      VALUES ('off','project','project-1',1,'project.meta-updated',${at(1)},'user',${'{"assistant":{"archivedAt":"x"}}'},'{}'),
             ('on','project','project-1',2,'project.meta-updated',${at(30)},'user',${'{"assistant":{"archivedAt":null}}'},'{}')`,
  };
  for (const [name, hold] of Object.entries(cases))
    it.effect(name, () => {
      const h = setup();
      return Effect.gen(function* () {
        const bridge = yield* RemoteAgentBridge;
        const sql = yield* SqlClient.SqlClient;
        yield* seed(
          h,
          [instruction("one", 1), instruction("two", 1)],
          { one: "error", two: "completed" },
          { idleSince: 0, now: 40 },
        );
        yield* hold(sql);
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(h.started()).toEqual([instructionId("two")]);
        expect(h.notices()).toHaveLength(1);
      }).pipe(Effect.provide(h.layer));
    });
});

it.effect("an unconfirmed Stop of the linked manager keeps the request and its place", () => {
  const h = setup();
  return Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    const store = yield* RemoteAgentStore;
    const sends = [report("a"), report("b")].map((send) => ({
      ...send,
      messageId: send.messageId.replace("peer:", "plain-"),
      replyTo: "manager",
      sender: { id: "manager", title: "Manager" },
    }));
    for (const send of sends) Reflect.deleteProperty(send, "noResult");
    yield* seed(h, sends, {}, { record: { creatorThreadId: "manager" } });
    yield* store.put(
      makeRecord({
        threadId: "manager",
        manager: true,
        createdAt: at(0),
        peerCreatedAt: TEST_NOW,
        stoppingAt: at(0),
      }),
    );
    yield* bridge.pollOnce;
    yield* bridge.pollOnce;
    expect((yield* queue).queuedSends).toEqual(sends);
    expect(h.notices()).toEqual([]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("a message that waited through a settle is not reported a second time", () => {
  const h = setup();
  return Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    const sql = yield* SqlClient.SqlClient;
    const id = `cp-queued-waiting:${instructionId("one")}`;
    yield* seed(h, [{ ...instruction("one"), baselineTurnId: "turn-0" }], { one: "completed" });
    h.peer.details.set("remote-1", { messages: [] });
    const idle = h.peer.threads.get("remote-1")!;
    h.peer.threads.set("remote-1", { ...idle, settledAt: at(0) });
    yield* bridge.pollOnce;
    expect(h.appended.map((command) => command.commandId)).toContain(id);
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES (${id},'thread','coordinator',${at(0)},1,'accepted')`;
    // A new message wakes the agent, and nobody can confirm the old one.
    h.peer.threads.set("remote-1", idle);
    yield* pollFor(8);
    expect(h.notices()).toEqual([]);
    expect(activities(h, "agent-send.failed")).toHaveLength(1);
    expect((yield* queue).queuedSends).toEqual([]);
  }).pipe(Effect.provide(h.layer));
});

it.effect("a message that wakes a settled agent does not repeat what its report says", () => {
  const h = setup();
  return Effect.gen(function* () {
    const bridge = yield* RemoteAgentBridge;
    const remote = yield* RemoteAgents;
    yield* seed(h, [instruction("one")], { one: "completed" });
    yield* remote.stop(yield* queue, { archive: false });
    yield* remote.settle(yield* queue, { archive: false });
    h.peer.threads.set("remote-1", {
      ...h.peer.threads.get("remote-1")!,
      settledAt: at(0),
    });
    // Sent before the next poll reports what the Stop ended.
    const sent = yield* remote.send(yield* queue, {
      text: "New work",
      sender: { id: COORDINATOR, title: "Acme" },
      replyTo: COORDINATOR,
      runtimeMode: "full-access",
    });
    expect(sent.dropped).toBeUndefined();
    yield* bridge.pollOnce;
    yield* bridge.pollOnce;
    expect(h.notices()).toHaveLength(1);
    expect(h.notices()[0]!.message.text).toContain("Do one");
  }).pipe(Effect.provide(h.layer));
});
