import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { Reach, type SendOutcome } from "./Reach.ts";
import type { OpenSend } from "./reachOutbox.ts";
import { makeReachBridge, type ReachAskRecord } from "./ReachBridge.ts";
import type { ResultsResult } from "./reachProtocol.ts";
import { makeScriptedReach, type ScriptedMachine } from "./testReach.ts";

const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-11-21T09:00:00.000Z";
const HOME = ProjectId.make("assistant-home");
const ASSISTANT = ThreadId.make("assistant");
const MESSAGE = "cp-send:ht-coord:ask:abc123def456:reach:r1";
const NOW = "2026-11-21T09:00:00.000Z";
/** Over a day before NOW. */
const LONG_AGO = "2026-11-20T08:00:00.000Z";

let answers: ResultsResult = { results: [], lost: [] };
const macbook: ScriptedMachine = {
  id: "env-macbook",
  label: "MacBook",
  online: true,
  answer: () => answers,
};
const scripted = makeScriptedReach([macbook]);
const enqueued: Array<string> = [];

const TestLayer = ProjectionThreadMessageRepositoryLive.pipe(
  Layer.provideMerge(scripted.layer),
  Layer.provideMerge(
    Layer.mock(AgentCompletionReactor)({
      enqueueProject: (projectId) => Effect.sync(() => void enqueued.push(projectId)),
    }),
  ),
  Layer.provideMerge(
    OrchestrationEngineLive.pipe(
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provideMerge(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-reach-bridge-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const dispatch = (command: OrchestrationCommand) =>
  Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command));

const seed = Effect.gen(function* () {
  yield* dispatch({
    type: "project.create",
    commandId: CommandId.make("p"),
    projectId: HOME,
    title: "Assistant",
    workspaceRoot: "/tmp/home",
    createdAt: AT,
  });
  yield* dispatch({
    type: "thread.create",
    commandId: CommandId.make("t"),
    threadId: ASSISTANT,
    projectId: HOME,
    title: "Assistant",
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: AT,
  });
});

const record = (askedAt: string): ReachAskRecord => ({
  machineId: "env-macbook",
  machineLabel: "MacBook",
  coordinatorThreadId: "ht-coord",
  coordinatorTitle: "Hometrace",
  messageId: MESSAGE,
  replyTo: ASSISTANT,
  askedAt,
});

const assistantMessages = Effect.flatMap(ProjectionThreadMessageRepository, (repository) =>
  repository.listByThreadId({ threadId: ASSISTANT }),
);

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.sync(() => {
    answers = { results: [], lost: [] };
    macbook.online = true;
    enqueued.length = 0;
  }).pipe(Effect.andThen(seed), Effect.andThen(effect), Effect.provide(TestLayer));

describe("ReachBridge", () => {
  it.effect("reports what became of a message once, and never wakes a stopped thread", () =>
    run(
      Effect.gen(function* () {
        const send = (requestId: string): OpenSend => ({
          requestId,
          op: "agent.peers",
          inputHash: "hash",
          machineId: "env-macbook",
          machineLabel: "MacBook",
          threadId: ASSISTANT,
          preview: "Check the total",
          ordered: true,
          sentAt: NOW,
          unsent: false,
        });
        const open = new Map(
          [send("a"), send("b"), send("c"), send("d")].map((item) => [item.requestId, item]),
        );
        const outcomes = new Map<string, SendOutcome | "silent" | null>([
          ["a", "silent"],
          ["b", { kind: "not-delivered" }],
          ["c", { kind: "refused", detail: "It is settled." }],
          ["d", { kind: "uncertain" }],
        ]);
        let asked = 0;
        const bridge = yield* makeReachBridge.pipe(
          Effect.updateService(Reach, (reach) => ({
            ...reach,
            unsettledSends: Effect.sync(() => [...open.values()]),
            resolveSend: ({ requestId }: OpenSend) =>
              Effect.sync(() => {
                asked++;
                return outcomes.get(requestId) ?? null;
              }),
            forgetSend: (requestId: string) => Effect.sync(() => void open.delete(requestId)),
          })),
        );
        const texts = assistantMessages.pipe(Effect.map((all) => all.map(({ text }) => text)));
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        // The machine did not answer, so it is left alone for a while.
        expect(asked).toBe(1);
        expect(yield* texts).toEqual([]);

        outcomes.set("a", { kind: "delivered", result: 1 });
        yield* TestClock.adjust("10 seconds");
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(open.size).toBe(0);
        expect(yield* texts).toEqual([
          expect.stringMatching(/MacBook \("Check the total"\): it arrived/),
          expect.stringMatching(/did not arrive and will not be delivered/),
          expect.stringMatching(/MacBook answered with an error: It is settled\.$/),
          expect.stringMatching(/unknown whether it arrived.*Check there before you send it again/),
        ]);
        expect(enqueued).toContain(HOME);
        // Reported before a crash, and again after it: still once.
        open.set("b", send("b"));
        yield* bridge.pollOnce;
        expect(yield* texts).toHaveLength(4);
        // The machine answered, but only to say that it cannot tell.
        open.set("u", send("u"));
        outcomes.set("u", { kind: "delivered", result: { unconfirmed: true } });
        yield* bridge.pollOnce;
        expect((yield* texts).slice(4)).toEqual([
          expect.stringMatching(/unknown whether it arrived.*Check there before you send it again/),
        ]);
        const sql = yield* SqlClient.SqlClient;
        // Only what the user stopped is left alone: the report shows, and wakes nothing.
        yield* dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("session"),
          threadId: ASSISTANT,
          session: {
            threadId: ASSISTANT,
            status: "running",
            providerName: "codex",
            providerInstanceId: CODEX,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: NOW,
          },
          createdAt: NOW,
        });
        yield* dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop"),
          threadId: ASSISTANT,
          createdAt: NOW,
        });
        enqueued.length = 0;
        open.set("e", send("e"));
        outcomes.set("e", { kind: "delivered", result: 1 });
        yield* bridge.pollOnce;
        expect(yield* texts).toHaveLength(5);
        expect(enqueued).toEqual([]);
        expect(
          yield* sql`SELECT summary FROM projection_thread_activities WHERE kind = 'agent.send.report'`,
        ).toEqual([{ summary: expect.stringContaining("it arrived") }]);
      }),
    ),
  );

  const settling = (send: OpenSend, outcome: SendOutcome) => {
    const state = { open: true, asked: 0 };
    return {
      state,
      bridge: makeReachBridge.pipe(
        Effect.updateService(Reach, (reach) => ({
          ...reach,
          unsettledSends: Effect.sync(() => (state.open ? [send] : [])),
          resolveSend: () =>
            Effect.sync(() => {
              state.asked++;
              return outcome;
            }),
          forgetSend: () => Effect.sync(() => void (state.open = false)),
        })),
      ),
    };
  };
  const openSend: OpenSend = {
    requestId: "late",
    op: "ask",
    inputHash: "hash",
    machineId: "env-macbook",
    machineLabel: "MacBook",
    threadId: ASSISTANT,
    preview: "Is it done?",
    sentAt: NOW,
    unsent: false,
  };

  it.effect("an ask that turned out to have arrived is answered like any other, once", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const { bridge: make, state } = settling(openSend, {
          kind: "delivered",
          result: {
            projectId: "acme",
            title: "Acme",
            coordinatorThreadId: "acme-coord",
            messageId: MESSAGE,
            startedNow: true,
          },
        });
        const bridge = yield* make;
        yield* bridge.pollOnce;
        expect(state.open).toBe(false);
        expect(yield* bridge.open).toEqual([
          { ...record(NOW), coordinatorThreadId: "acme-coord", coordinatorTitle: "Acme" },
        ]);
        expect((yield* assistantMessages)[0]?.text).toContain("the answer will come here");
        answers = {
          results: [
            { threadId: "acme-coord", messageId: MESSAGE, threadTitle: "Acme", text: "Yes." },
          ],
          lost: [],
        };
        yield* TestClock.adjust("5 seconds");
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect((yield* assistantMessages).map(({ text }) => text)).toEqual([
          expect.stringContaining("the answer will come here"),
          "Yes.",
        ]);
      }),
    ),
  );

  it.effect("a create that turned out to have worked names what it made", () =>
    run(
      Effect.gen(function* () {
        const { bridge: make } = settling(
          { ...openSend, op: "agent.peers" },
          { kind: "delivered", result: { threadId: "new-agent" } },
        );
        yield* (yield* make).pollOnce;
        const [report] = yield* assistantMessages;
        expect(report?.text).toContain("it was carried out. Do not repeat it.");
        expect(report?.text).toContain("new-agent");
      }),
    ),
  );

  it.effect("a message without an outcome, or whose Project moves, holds up no other report", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const other = ThreadId.make("other");
        yield* dispatch({
          type: "project.create",
          commandId: CommandId.make("p2"),
          projectId: ProjectId.make("p2"),
          title: "Other",
          workspaceRoot: "/tmp/other",
          createdAt: AT,
        });
        yield* dispatch({
          type: "thread.create",
          commandId: CommandId.make("t2"),
          threadId: other,
          projectId: ProjectId.make("p2"),
          title: "Other",
          modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: AT,
        });
        yield* sql`INSERT INTO project_move_fences (project_id, move_id) VALUES ('p2', 'move')`;
        const open = new Map(
          [
            { ...openSend, requestId: "running" },
            { ...openSend, requestId: "moving", op: "thread.send", threadId: other },
            { ...openSend, requestId: "last", op: "thread.send" },
          ].map((send) => [send.requestId, send]),
        );
        const asked: Array<string> = [];
        const bridge = yield* makeReachBridge.pipe(
          Effect.updateService(Reach, (reach) => ({
            ...reach,
            unsettledSends: Effect.sync(() => [...open.values()]),
            resolveSend: ({ requestId }: OpenSend) =>
              Effect.sync((): SendOutcome | null => {
                asked.push(requestId);
                return requestId === "running" ? null : { kind: "delivered", result: 1 };
              }),
            forgetSend: (requestId: string) => Effect.sync(() => void open.delete(requestId)),
          })),
        );
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(asked).toEqual(["running", "moving", "last"]);
        expect([...open.keys()]).toEqual(["running", "moving"]);
        expect(yield* assistantMessages).toHaveLength(1);

        const reports = sql`SELECT text FROM projection_thread_messages WHERE thread_id = 'other'`;
        yield* TestClock.adjust("2 minutes");
        yield* bridge.pollOnce;
        expect(yield* reports).toEqual([]);
        yield* sql`DELETE FROM project_move_fences`;
        for (let pass = 0; pass < 3; pass++) {
          yield* TestClock.adjust("2 minutes");
          yield* bridge.pollOnce;
        }
        expect(yield* reports).toEqual([{ text: expect.stringContaining("it was carried out") }]);
        expect(asked.filter((id) => id === "moving")).toHaveLength(1);
      }),
    ),
  );

  it.effect("a report that could not be stored is kept, and tried again after a pause", () =>
    run(
      Effect.gen(function* () {
        let broken = true;
        const { bridge: make, state } = settling(
          { ...openSend, op: "thread.send", ordered: true },
          { kind: "not-delivered" },
        );
        const bridge = yield* make.pipe(
          Effect.updateService(ProjectionSnapshotQuery, (snapshots) => ({
            ...snapshots,
            getThreadShellById: (id: ThreadId) =>
              broken
                ? Effect.fail(new PersistenceSqlError({ operation: "read", detail: "busy" }))
                : snapshots.getThreadShellById(id),
          })),
        );
        for (let pass = 0; pass < 5; pass++) yield* bridge.pollOnce;
        expect(state).toEqual({ open: true, asked: 1 });
        broken = false;
        yield* TestClock.adjust("10 seconds");
        yield* bridge.pollOnce;
        yield* bridge.pollOnce;
        expect(state).toEqual({ open: false, asked: 1 });
        expect(yield* assistantMessages).toHaveLength(1);
      }),
    ),
  );

  it.effect("appends a remote answer into the Assistant once, under the push id", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const bridge = yield* makeReachBridge;
        const now = NOW;
        yield* bridge.track(record(now));
        yield* bridge.pollOnce;
        expect(yield* assistantMessages).toEqual([]);
        expect(yield* bridge.open).toHaveLength(1);

        answers = {
          results: [
            {
              threadId: "ht-coord",
              messageId: MESSAGE,
              threadTitle: "Hometrace",
              text: 'Result from agent "Hometrace" (threadId ht-coord): finished\n\nNothing.',
            },
          ],
          lost: [],
        };
        yield* bridge.pollOnce;
        yield* bridge.track(record(now));
        yield* bridge.pollOnce;
        const messages = yield* assistantMessages;
        expect(messages.map((message) => message.messageId)).toEqual([
          agentPushId("ht-coord", MESSAGE),
        ]);
        expect(messages[0]?.source).toEqual({
          kind: "agent",
          threadId: "ht-coord",
          threadTitle: "Hometrace (on MacBook)",
        });
        expect(enqueued).toContain(HOME);
        expect(yield* bridge.open).toEqual([]);
      }),
    ),
  );

  it.effect("keeps waiting while the machine is offline, then gives up after a day", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const bridge = yield* makeReachBridge;
        macbook.online = false;
        yield* bridge.track(record(NOW));
        yield* bridge.pollOnce;
        expect(yield* bridge.open).toHaveLength(1);
        expect(yield* assistantMessages).toEqual([]);

        // A restarted bridge reads the same file and has no backoff yet.
        const fresh = yield* makeReachBridge;
        yield* fresh.track({ ...record(LONG_AGO), messageId: `${MESSAGE}-old` });
        yield* fresh.pollOnce;
        const messages = yield* assistantMessages;
        expect(messages.map((message) => message.messageId)).toEqual([
          `${agentPushId("ht-coord", `${MESSAGE}-old`)}:timeout`,
        ]);
        expect(messages[0]?.text).toContain("MacBook has not answered for a day");
      }),
    ),
  );

  it.effect("tells the Assistant when the coordinator is gone", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const bridge = yield* makeReachBridge;
        yield* bridge.track({ ...record(NOW), messageId: `${MESSAGE}-lost` });
        answers = { results: [], lost: [{ threadId: "ht-coord", messageId: `${MESSAGE}-lost` }] };
        yield* bridge.pollOnce;
        const messages = yield* assistantMessages;
        expect(messages.at(-1)?.text).toContain("That coordinator is gone on MacBook");
        expect(yield* bridge.open).toEqual([]);
      }),
    ),
  );
});
