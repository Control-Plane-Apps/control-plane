import { answerReceipts } from "../orchestration/quietStatus.ts";
import * as Legacy from "./status139.fixture.ts";
import { readStatusUpdates } from "../orchestration/statusUpdates.ts";
import { TestClock } from "effect/testing";
import {
  StatusHistoryResult,
  quietRetryCommand,
  MessageId,
  AssistantNeedsYouReplyResult,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  findGlobalAssistantProject,
  EventId,
  ProjectId,
  ProviderInstanceId,
  REACH_RESULT_ACTIVITY_KIND,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
  OrchestrationCommand,
  ClientOrchestrationCommand,
  WsRpcGroup,
  ORCHESTRATION_WS_METHODS,
} from "@cp/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeAgentPushQueries } from "../orchestration/agentPushes.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { RemoteAgents } from "../agentMachines/RemoteAgents.ts";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { AgentReadResult } from "../mcp/toolkits/agents/tools.ts";
import { AgentMessageResult, AgentPeer } from "../mcp/toolkits/threads/tools.ts";
import { ServerConfig } from "../config.ts";
import * as MemoryLedger from "../memory/MemoryLedger.ts";
import { listCurrent } from "../memory/ledgerReader.ts";
import { LedgerWriter } from "../memory/ledgerWriter.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import {
  isReachableProject,
  overviewProjectsOf,
  overviewWorkspacesOf,
} from "../mcp/toolkits/assistant/handlers.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import * as FileSystem from "effect/FileSystem";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { make as makeReachHost, ReachHostDependencies } from "./ReachHost.ts";
import {
  ConfirmResult,
  AskResult,
  DescribeResult,
  MemorySyncResult,
  OverviewResult,
  ResultsResult,
  StatusHoldResult,
  ThreadFindResult,
  ThreadSendResult,
  type ReachOp,
  ReachResponse,
} from "./reachProtocol.ts";
import { makeScriptedReach } from "./testReach.ts";
import { noteSent, reachInputHash } from "./reachSent.ts";

const CODEX = ProviderInstanceId.make("codex");
const AT = "2026-11-21T09:00:00.000Z";
const ACME = ProjectId.make("acme");
const HOME = ProjectId.make("assistant-home");
const ACME_COORD = ThreadId.make("acme-coord");
const ASSISTANT = ThreadId.make("assistant");
const SELF = "env-macbook";
const MINI = { environmentId: "env-mini", label: "Mac mini" };

let confirms = true;
let confirmFailure: string | undefined;
let assistantOnMini = true;
const confirmsAsked: Array<unknown> = [];
// The Mac mini, as this server's own link reaches it: it vouches for its requests.
const scripted = makeScriptedReach([
  {
    id: "env-mini",
    label: "Mac mini",
    online: true,
    answer: (op, input) => {
      if (op === "describe") {
        return {
          assistant: assistantOnMini
            ? { threadId: "mini-assistant", projectId: "mini-home" }
            : null,
        };
      }
      if (op === "confirm") {
        if (confirmFailure) throw new Error(confirmFailure);
        confirmsAsked.push(input);
        return { sent: confirms };
      }
      throw new Error(`unexpected ${op}`);
    },
  },
  {
    id: "env-linked-peer",
    label: "Other linked peer",
    online: true,
    answer: (op) => {
      if (op === "confirm") return { sent: true };
      if (op === "describe") return { assistant: null };
      throw new Error(`unexpected ${op}`);
    },
  },
]);

function testLayer(databasePath?: string) {
  return ReachHostDependencies.pipe(
    Layer.provideMerge(scripted.layer),
    Layer.provideMerge(
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(SELF)),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make(SELF),
          label: "MacBook",
        } as ExecutionEnvironmentDescriptor),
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
        Layer.provideMerge(
          databasePath ? makeSqlitePersistenceLive(databasePath) : SqlitePersistenceMemory,
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-reach-host-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
}
const TestLayer = testLayer();
let counter = 0;
const cid = () => CommandId.make(`c-${(counter += 1)}`);
const dispatch = (command: OrchestrationCommand) =>
  Effect.flatMap(OrchestrationEngineService, (engine) => engine.dispatch(command));

/** A coordinated Project here, and optionally this machine's own Assistant. */
const seed = (withAssistant: boolean) =>
  Effect.gen(function* () {
    const projects: ReadonlyArray<readonly [ProjectId, ThreadId, string, "global" | undefined]> = [
      [ACME, ACME_COORD, "Acme", undefined],
      ...(withAssistant ? [[HOME, ASSISTANT, "Assistant", "global"] as const] : []),
    ];
    for (const [projectId, coord, title, scope] of projects) {
      yield* dispatch({
        type: "project.create",
        commandId: cid(),
        projectId,
        title,
        workspaceRoot: `/tmp/${projectId}`,
        createdAt: AT,
      });
      yield* dispatch({
        type: "thread.create",
        commandId: cid(),
        threadId: coord,
        projectId,
        title,
        modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: AT,
      });
      yield* dispatch({
        type: "project.meta.update",
        commandId: cid(),
        projectId,
        assistant: { coordinatorThreadId: coord, ...(scope ? { scope } : {}) },
      });
    }
  });

let request = 0;
const call = <A, I>(
  op: ReachOp,
  input: unknown,
  result: Schema.Codec<A, I>,
  caller: { environmentId: string; label: string } = MINI,
  requestId = `req${(request += 1)}xyz`,
  subject: string | null = `agent-machine:${caller.environmentId}`,
) =>
  Effect.gen(function* () {
    const host = yield* makeReachHost;
    const response = yield* host.handle(
      {
        op,
        requestId,
        caller: { ...caller, threadId: "mini-assistant", threadTitle: "Assistant" },
        input,
      },
      subject === null ? undefined : { subject },
    );
    if (!response.ok) return { ok: false as const, error: response.error };
    return {
      ok: true as const,
      value: yield* Schema.decodeUnknownEffect(result)(response.result).pipe(Effect.orDie),
    };
  });

const run = <A, E, R>(effect: Effect.Effect<A, E, R>, withAssistant = false) =>
  Effect.sync(() => {
    confirms = true;
    assistantOnMini = true;
  }).pipe(Effect.andThen(seed(withAssistant)), Effect.andThen(effect), Effect.provide(TestLayer));

describe("ReachHost", () => {
  it.effect(
    "authorizes a placed agent by machine, thread and Project for peer discovery, history and delivery",
    () =>
      run(
        Effect.gen(function* () {
          const origin = { threadId: "mini-assistant", projectId: "mini-acme" };
          const list = Schema.Struct({ peers: Schema.Array(AgentPeer) });
          const peers = yield* call("agent.peers", { ...origin, action: "list" }, list);
          expect(peers.ok && peers.value.peers.map((p) => p.threadId)).toEqual([ACME_COORD]);
          for (const altered of [{ projectId: "other-project" }, { threadId: "another-agent" }]) {
            expect(
              (yield* call("agent.peers", { ...origin, ...altered, action: "list" }, list)).ok,
            ).toBe(false);
          }
          expect(
            (yield* call("agent.peers", { ...origin, action: "list" }, list, {
              environmentId: "env-linked-peer",
              label: "Other peer",
            })).ok,
          ).toBe(false);
          const send = (thread: string) =>
            call(
              "agent.peers",
              { ...origin, action: "message", thread, notify: true, message: "Ready for review" },
              AgentMessageResult,
            );
          expect((yield* send(ASSISTANT)).ok).toBe(false);
          expect((yield* send(ACME_COORD)).ok).toBe(true);
          const read = (agent: string) =>
            call("agent.peers", { ...origin, action: "read", target: { agent } }, AgentReadResult);
          expect((yield* read(ASSISTANT)).ok).toBe(false);
          const readBack = yield* read(ACME_COORD);
          expect(readBack.ok && readBack.value.turns[0]?.request).toContain("Ready for review");
          confirms = false;
          expect((yield* call("agent.peers", { ...origin, action: "list" }, list)).ok).toBe(false);
        }).pipe(
          Effect.provide(
            Layer.mock(RemoteAgents)({
              get: (id) =>
                Effect.succeed(
                  id === "mini-assistant"
                    ? Option.some(
                        makeRecord({
                          threadId: id,
                          machineId: "env-mini",
                          peerProjectId: "mini-acme",
                          homeProjectId: ACME,
                        }),
                      )
                    : Option.none(),
                ),
              list: () => Effect.succeed([]),
            }),
          ),
        ),
        true,
      ),
  );

  it.effect("refuses a call from its own environment", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call("describe", {}, DescribeResult, {
          environmentId: SELF,
          label: "MacBook",
        });
        expect(result).toEqual({ ok: false, error: "A machine cannot reach itself." });
      }),
    ),
  );

  it.effect("describes the machine and its Assistant", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call("describe", {}, DescribeResult);
        expect(result).toEqual({
          ok: true,
          value: {
            environmentId: SELF,
            label: "MacBook",
            assistant: { threadId: ASSISTANT, projectId: HOME, createdAt: AT },
            linked: ["env-mini", "env-linked-peer"],
          },
        });
      }),
      true,
    ),
  );

  it.effect("lists its Projects for the overview, never a global Assistant", () =>
    run(
      Effect.gen(function* () {
        yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actorThreadId: ACME_COORD,
          createdAt: AT,
          change: {
            kind: "upsert",
            id: "rollout",
            title: "Rollout",
            summary: "Review invites",
            state: "working",
            agents: [ACME_COORD],
          },
        });
        const result = yield* call("overview", {}, OverviewResult);
        expect(result.ok && result.value.projects[0]?.agentTitles).toEqual({
          [ACME_COORD]: "Acme",
        });
        expect(result.ok && result.value.projects.map((project) => project.title)).toEqual([
          "Acme",
        ]);
      }),
      true,
    ),
  );

  it.effect("holds an ask for the coordinator with a reach id and the remote replyTo", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call(
          "ask",
          { askId: "abc123def456", projectId: ACME, question: "What is blocked?" },
          AskResult,
        );
        if (!result.ok) throw new Error(result.error);
        expect(result.value.coordinatorThreadId).toBe(ACME_COORD);
        expect(result.value.messageId).toMatch(/^cp-send:acme-coord:ask:abc123def456:reach:/);
        const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
          threadId: ACME_COORD,
        });
        const held = messages.find((message) => message.messageId === result.value.messageId);
        expect(held?.source).toEqual({
          kind: "agent",
          threadId: "mini-assistant",
          threadTitle: "Assistant (on Mac mini)",
          replyTo: "mini-assistant",
          quietOrigin: true,
        });
      }),
    ),
  );

  it.effect("returns a kept answer, and reports a request whose thread is gone as lost", () =>
    run(
      Effect.gen(function* () {
        const messageId = `cp-send:${ACME_COORD}:ask:abc123def456:reach:r1`;
        const pushId = agentPushId(ACME_COORD, messageId);
        yield* dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(pushId),
          threadId: ACME_COORD,
          activity: {
            id: EventId.make(pushId),
            tone: "info",
            kind: REACH_RESULT_ACTIVITY_KIND,
            summary: "Answer sent",
            payload: { detail: "", replyTo: "mini-assistant", text: "Nothing is blocked." },
            turnId: null,
            createdAt: AT,
          },
          createdAt: AT,
        });
        const result = yield* call(
          "results",
          {
            requests: [
              { threadId: ACME_COORD, messageId },
              { threadId: ACME_COORD, messageId: "cp-send:acme-coord:pending" },
              { threadId: "gone-coord", messageId: "cp-send:gone-coord:x" },
            ],
          },
          ResultsResult,
        );
        expect(result).toEqual({
          ok: true,
          value: {
            results: [
              { threadId: ACME_COORD, messageId, threadTitle: "Acme", text: "Nothing is blocked." },
            ],
            lost: [{ threadId: "gone-coord", messageId: "cp-send:gone-coord:x" }],
          },
        });
      }),
    ),
  );

  it.effect(
    "rejects encoded client and invalid internal Status identities before any projection changes",
    () =>
      run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(AT));
          const rpc = WsRpcGroup.requests.get(ORCHESTRATION_WS_METHODS.dispatchCommand);
          expect(rpc?.payloadSchema).toBe(ClientOrchestrationCommand);
          const encode = Schema.encodeSync(Schema.fromJsonString(OrchestrationCommand));
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationCommand));
          const client = Schema.decodeUnknownEffect(
            Schema.fromJsonString(ClientOrchestrationCommand),
          );
          const repository = yield* ProjectionProjectRepository;
          const sql = yield* SqlClient.SqlClient;
          const read = Effect.gen(function* () {
            const row = Option.getOrThrow(yield* repository.getById({ projectId: ACME }));
            return {
              board: row.assistant?.statuses,
              history: yield* readStatusUpdates(sql, { projectId: ACME, statusId: "identity" }),
            };
          });
          const initial = yield* read;
          const write = {
            type: "project.status.set",
            projectId: ACME,
            createdAt: AT,
            change: { kind: "upsert", id: "identity", title: "Identity", summary: "Ready" },
          } as const;
          const trusted = {
            ...write,
            commandId: cid(),
            actor: "status-model",
            expectedRevision: null,
          } as const;
          for (const command of [
            { ...write, commandId: cid() },
            { ...trusted, commandId: cid(), actorThreadId: ACME_COORD },
            {
              ...trusted,
              commandId: cid(),
              remoteActor: { ...MINI, threadId: ThreadId.make("mini-assistant") },
            },
          ]) {
            const payload = encode(command);
            yield* Effect.flip(client(payload));
            yield* Effect.flip(dispatch(decode(payload)));
            expect(yield* read).toEqual(initial);
          }
          const encoded = encode(trusted);
          yield* Effect.flip(client(encoded));
          expect(yield* read).toEqual(initial);
          yield* dispatch(decode(encoded));
          expect(yield* read).toMatchObject({
            board: [{ id: "identity", summary: "Ready" }],
            history: { updates: [{ actor: "status-model", text: "Ready" }] },
          });
        }),
      ),
  );

  it.effect("binds forwarded writes to the verified Reach sender regardless of actor claims", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(AT));
        const repository = yield* ProjectionProjectRepository;
        const sql = yield* SqlClient.SqlClient;
        const before = yield* repository.getById({ projectId: ACME });
        const input = {
          projectId: ACME,
          note: false,
          actor: "status-model",
          actorThreadId: ACME_COORD,
          input: {
            kind: "in-progress",
            id: "forwarded",
            title: "Forwarded",
            summary: "Ready",
            actor: "status-model",
            actorThreadId: ACME_COORD,
            expectedRevision: null,
          },
        };
        const history = readStatusUpdates(sql, { projectId: ACME, statusId: "forwarded" });
        for (const op of ["status.set", "status.setNonDecision"] as const) {
          expect(
            (yield* call(
              op,
              input,
              Schema.Unknown,
              MINI,
              undefined,
              "agent-machine:env-linked-peer",
            )).ok,
          ).toBe(false);
          expect(yield* repository.getById({ projectId: ACME })).toEqual(before);
          expect((yield* history).updates).toEqual([]);
        }
        expect((yield* call("status.setNonDecision", input, Schema.Unknown)).ok).toBe(true);
        expect((yield* history).updates).toMatchObject([{ actor: "assistant", text: "Ready" }]);
      }),
    ),
  );

  it.effect("round trips new work through the 0.0.139 client and linked server", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(AT));
        const outcomes = ["Ready", "Tested", "In the build"].map((label, index) => ({
          label,
          complete: index === 0,
        }));
        yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actorThreadId: ACME_COORD,
          createdAt: AT,
          change: {
            kind: "upsert",
            id: "work",
            title: "Work",
            summary: "Ready",
            nextDeploy: true,
            outcomes,
          },
        });
        const update = "The download is ready to try. Next we will check that it opens offline.";
        yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actor: "status-model",
          expectedRevision: AT,
          createdAt: AT,
          change: {
            kind: "upsert",
            id: "work",
            update,
          },
        });
        const listed = yield* call("status.list", { projectId: ACME }, Legacy.StatusListResult);
        expect(listed).toMatchObject({
          ok: true,
          value: { statuses: [{ id: "work", summary: "Ready" }] },
        });
        if (!listed.ok) return;
        expect(listed.value.statuses[0]).not.toHaveProperty("outcomes");
        const input = Legacy.decodeWrite({
          id: "work",
          kind: "in-progress",
          summary: "Checked",
        });
        const result = yield* call(
          "status.set",
          { projectId: ACME, note: false, input },
          Legacy.StatusSetResult,
        );
        expect(result).toMatchObject({ ok: true, value: { status: { summary: "Checked" } } });
        const row = Option.getOrThrow(
          yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
        );
        const status = row.assistant?.statuses?.[0];
        expect(status).toMatchObject({
          nextDeploy: true,
          outcomes: [{ complete: true }, { complete: false }, { complete: false }],
        });
        expect(Legacy.decodeStatus(status)).toMatchObject({
          summary: "Checked",
        });
        expect(status).not.toHaveProperty("update");
        expect(status).not.toHaveProperty("updates");
        const target = { environmentId: SELF, projectId: ACME, statusId: "work", limit: 2 };
        const page = (before?: number) =>
          call(
            "status.history",
            before === undefined ? target : { ...target, before },
            StatusHistoryResult,
          );
        const first = yield* page();
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        expect(first.value.updates).toEqual([
          { text: "Checked", actor: "assistant", at: AT },
          { text: update, actor: "status-model", at: AT },
        ]);
        expect(first.value.before).toBeDefined();
        expect(yield* page(first.value.before)).toEqual({
          ok: true,
          value: { updates: [{ text: "Ready", actor: "coordinator", at: AT }] },
        });
        yield* TestClock.adjust("5 days");
        expect(yield* page(first.value.before)).toEqual({ ok: true, value: { updates: [] } });
        expect(yield* page()).toEqual({
          ok: true,
          value: { updates: [{ text: "Checked", actor: "assistant", at: AT }] },
        });
      }),
    ),
  );

  it.effect("writes Status as the remote Assistant and notes the coordinator", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call(
          "status.setNonDecision",
          {
            projectId: ACME,
            note: true,
            input: { id: "payouts", title: "Payouts", kind: "in-progress", summary: "Running" },
          },
          Schema.Unknown,
        );
        expect(result.ok).toBe(true);
        const row = yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME });
        const statuses = row._tag === "Some" ? (row.value.assistant?.statuses ?? []) : [];
        expect(statuses.map((status) => status.title)).toEqual(["Payouts"]);
        const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
          threadId: ACME_COORD,
        });
        expect(messages.some((message) => message.messageId.includes("status-note:"))).toBe(true);
      }),
    ),
  );

  it.effect("protects decisions on both linked write operations, even with notes disabled", () =>
    run(
      Effect.gen(function* () {
        const question = {
          id: "ship",
          title: "Ship",
          summary: "Ready",
          question: "Ship?",
          recommendation: "Yes",
          answer: "Yes",
        };
        for (const op of ["status.set", "status.setNonDecision"] as const) {
          for (const fields of [
            { nextDeploy: true },
            { outcomes: ["A", "B", "C"].map((label) => ({ label, complete: false })) },
          ]) {
            const denied = yield* call(
              op,
              {
                projectId: ACME,
                note: false,
                input: {
                  id: "work",
                  kind: "in-progress",
                  title: "Work",
                  summary: "Ready",
                  actorThreadId: ACME_COORD,
                  actor: "status-model",
                  ...fields,
                },
              },
              Schema.Unknown,
            );
            expect(denied).toMatchObject({
              ok: false,
              error: expect.stringContaining("deployment membership or outcomes"),
            });
          }
          const create = yield* call(
            op,
            {
              projectId: ACME,
              note: false,
              input: {
                ...question,
                kind: "decide",
                actor: "status-model",
                actorThreadId: ACME_COORD,
              },
            },
            Schema.Unknown,
          );
          expect(create).toMatchObject({
            ok: false,
            error: expect.stringContaining("owning Project"),
          });
        }
        yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actorThreadId: ACME_COORD,
          createdAt: AT,
          change: { kind: "upsert", ...question },
        });
        for (const op of ["status.set", "status.setNonDecision"] as const) {
          for (const remove of [false, true]) {
            const result = yield* call(
              op,
              { projectId: ACME, note: false, input: { id: "ship", kind: "done", remove } },
              Schema.Unknown,
            );
            expect(result).toMatchObject({
              ok: false,
              error: expect.stringContaining("owning Project"),
            });
          }
        }
        const collision = yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actorThreadId: ACME_COORD,
          remoteActor: { ...MINI, threadId: ACME_COORD },
          createdAt: AT,
          change: { kind: "remove", id: "ship" },
        }).pipe(Effect.flip);
        expect(String(collision)).toContain("owning Project");
      }),
    ),
  );

  for (const source of ["local", "linked"]) {
    it.effect(`keeps a ${source} Stop on a partial answer through coordinator restart`, () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "status-stop-",
        });
        const db = NodePath.join(dir, "test.sqlite");
        const pending = Effect.gen(function* () {
          return yield* makeAgentPushQueries(
            yield* SqlClient.SqlClient,
          ).listProjectsWithHeldDeliveries();
        });
        yield* Effect.gen(function* () {
          yield* seed(false);
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            createdAt: AT,
            change: {
              kind: "upsert",
              id: "ship",
              title: "Ship",
              summary: "Waiting",
              questions: ["First?", "Second?"].map((question) => ({
                question,
                recommendation: "Yes",
                answer: "Yes",
              })),
            },
          });
          const project = Option.getOrThrow(
            yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
          );
          const openedAt = project.assistant!.statuses![0]!.decision!.openedAt;
          expect(
            (yield* call(
              "status.submit",
              {
                environmentId: SELF,
                projectId: ACME,
                coordinatorThreadId: ACME_COORD,
                statusId: "ship",
                answers: [{ openedAt, response: "Yes" }],
              },
              AssistantNeedsYouReplyResult,
            )).ok,
          ).toBe(true);
          expect(yield* pending).toEqual([ACME]);
          if (source === "linked") {
            expect(
              yield* call(
                "status.hold",
                {
                  environmentId: SELF,
                  projectId: ACME,
                  coordinatorThreadId: ACME_COORD,
                  statusId: "ship",
                  openedAt,
                },
                StatusHoldResult,
              ),
            ).toMatchObject({ ok: true, value: { recorded: true } });
          } else {
            yield* dispatch({
              type: "thread.turn.start",
              commandId: cid(),
              threadId: ACME_COORD,
              createdAt: AT,
              message: {
                messageId: MessageId.make("stop"),
                role: "user",
                text: "Stop",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
            });
          }
          expect(yield* pending).toEqual([]);
        }).pipe(Effect.provide(testLayer(db)));
        expect(yield* pending.pipe(Effect.provide(testLayer(db)))).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  it.effect(
    "submits a subset once over a verified link and refuses stale or conflicting answers",
    () =>
      run(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(AT));
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            createdAt: AT,
            change: {
              kind: "upsert",
              id: "ship",
              title: "Ship",
              summary: "Waiting",
              questions: ["First?", "Second?", "Third?"].map((question) => ({
                question,
                recommendation: "Yes",
                answer: "Yes",
              })),
            },
          });
          const read = Effect.gen(function* () {
            const project = Option.getOrThrow(
              yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
            );
            return project.assistant!.statuses![0]!;
          });
          const row = yield* read;
          const update = "The review finished.";
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actor: "status-model",
            expectedRevision: row.updatedAt,
            createdAt: AT,
            change: { kind: "upsert", id: "ship", update },
          });
          expect(yield* read).toEqual(row);
          const answers = row
            .questions!.slice(0, 2)
            .map(({ openedAt }) => ({ openedAt, response: "Yes" }));
          const target = { environmentId: SELF, projectId: ACME, statusId: "ship" };
          const submit = (items: typeof answers) =>
            call(
              "status.submit",
              { ...target, coordinatorThreadId: ACME_COORD, answers: items },
              AssistantNeedsYouReplyResult,
            );
          expect((yield* submit(answers)).ok).toBe(true);
          expect((yield* submit(answers.toReversed())).ok).toBe(true);
          expect((yield* submit([{ ...answers[0]!, response: "No" }])).ok).toBe(false);
          expect(
            (yield* submit([{ openedAt: "2000-01-01T00:00:00.000Z", response: "No" }])).ok,
          ).toBe(false);
          const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          });
          expect(messages).toHaveLength(1);
          expect(messages[0]?.text).toContain("First?\nYes\n\nSecond?\nYes");
          const partial = yield* read;
          expect(partial.decision?.question).toBe("Third?");
          const messageId = MessageId.make(messages[0]!.messageId);
          const receipts = answerReceipts(
            ACME,
            ACME_COORD,
            [],
            [partial],
            new Map([[messageId, "dropped"]]),
          );
          expect(receipts.map((r) => r.retryable)).toEqual([true, true]);
          yield* dispatch({
            type: "thread.quiet.publish",
            threadId: ACME_COORD,
            commandId: cid(),
            createdAt: AT,
            quietThread: {
              revision: 1,
              updatedAt: AT,
              items: [],
              decisions: [],
              readRevision: 0,
              activity: [],
              activeCount: 0,
              alertIds: [],
              history: [],
              answerReceipts: receipts,
            },
          });
          const retry = quietRetryCommand(ACME_COORD, messageId, AT);
          const receipt = yield* dispatch(retry);
          expect(yield* dispatch(retry)).toEqual(receipt);
          expect(
            yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
              threadId: ACME_COORD,
            }),
          ).toEqual(messages);
          expect((yield* read).decision?.question).toBe("Third?");
          const move = (updatedAt: string) =>
            call("status.move", { ...target, updatedAt, nextDeploy: true }, Schema.Unknown);
          expect((yield* move(row.updatedAt)).ok).toBe(false);
          expect((yield* move(partial.updatedAt)).ok).toBe(true);
          expect((yield* read).nextDeploy).toBe(true);
          expect(yield* call("status.history", target, Schema.Unknown)).toMatchObject({
            ok: true,
            value: { updates: [{ text: update, actor: "status-model" }, { text: "Waiting" }] },
          });
          const sql = yield* SqlClient.SqlClient;
          expect(yield* makeAgentPushQueries(sql).hasHeldDelivery(ACME_COORD)).toBe(true);
          const hold = (openedAt: string, coordinatorThreadId = ACME_COORD) =>
            call("status.hold", { ...target, coordinatorThreadId, openedAt }, StatusHoldResult);
          expect(yield* hold(partial.decision!.openedAt)).toMatchObject({
            value: { recorded: false },
          });
          expect(yield* hold(answers[0]!.openedAt, ASSISTANT)).toMatchObject({
            value: { recorded: false },
          });
          expect(yield* hold(answers[1]!.openedAt)).toMatchObject({ value: { recorded: true } });
          expect(yield* makeAgentPushQueries(sql).hasHeldDelivery(ACME_COORD)).toBe(false);
          expect((yield* read).decision).toEqual(partial.decision);
        }),
      ),
  );

  for (const statusKind of ["done", "in-progress", "decide"] as const) {
    it.effect(
      `delivers a free reply on a ${statusKind} row once without answering a decision`,
      () =>
        run(
          Effect.gen(function* () {
            yield* dispatch({
              type: "project.status.set",
              commandId: cid(),
              projectId: ACME,
              actorThreadId: ACME_COORD,
              createdAt: AT,
              change: {
                kind: "upsert",
                id: "ship",
                title: "Ship",
                summary: "Ready",
                statusKind,
                ...(statusKind === "decide"
                  ? { question: "Ship?", recommendation: "Yes", answer: "Yes" }
                  : {}),
              },
            });
            const send = () =>
              call(
                "status.submit",
                {
                  environmentId: SELF,
                  projectId: ACME,
                  coordinatorThreadId: ACME_COORD,
                  statusId: "ship",
                  reply: { id: "98ab3cee-99ac-47d9-b102-b8613b300cd2", text: "What changed?" },
                },
                AssistantNeedsYouReplyResult,
              );
            expect((yield* send()).ok).toBe(true);
            expect((yield* send()).ok).toBe(true);
            const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
              threadId: ACME_COORD,
            });
            expect(messages).toHaveLength(1);
            expect(messages[0]?.text).toContain("[status:ship]");
            expect(messages[0]?.text).toContain("What changed?");
            const project = Option.getOrThrow(
              yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
            );
            const row = project.assistant!.statuses![0]!;
            expect(row.kind).toBe(statusKind);
            expect(row.decision?.answeredAt).toBeUndefined();
          }),
        ),
    );
  }

  it.effect("keeps removed versions stale across same-tick replacement and recreation", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(AT));
        const write = (names: string[]) =>
          dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            createdAt: AT,
            change: names.length
              ? {
                  kind: "upsert",
                  id: "same",
                  title: "Work",
                  summary: "Ready",
                  questions: names.map((question) => ({
                    question,
                    recommendation: "Yes",
                    answer: "Yes",
                  })),
                }
              : { kind: "remove", id: "same" },
          });
        const read = Effect.gen(function* () {
          const project = Option.getOrThrow(
            yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
          );
          return project.assistant!.statuses![0]!;
        });
        yield* write(["A", "B", "C", "D", "E"]);
        const original = yield* read;
        const last = original.questions!.at(-1)!.openedAt;
        const stale = (openedAt: string) =>
          call(
            "status.submit",
            {
              environmentId: SELF,
              projectId: ACME,
              coordinatorThreadId: ACME_COORD,
              statusId: "same",
              answers: [{ openedAt, response: "Yes" }],
            },
            AssistantNeedsYouReplyResult,
          );
        yield* write(["A"]);
        yield* write(["A", "Replacement", "Another", "Third"]);
        const replacement = yield* read;
        expect(replacement.questions![0]!.openedAt).toBe(original.questions![0]!.openedAt);
        expect(Date.parse(replacement.questions![1]!.openedAt)).toBeGreaterThan(Date.parse(last));
        expect((yield* stale(last)).ok).toBe(false);
        yield* write([]);
        yield* write(["Recreated"]);
        expect(Date.parse((yield* read).decision!.openedAt)).toBeGreaterThan(
          Date.parse(replacement.questions!.at(-1)!.openedAt),
        );
        expect((yield* stale(original.questions![0]!.openedAt)).ok).toBe(false);
        expect(
          yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          }),
        ).toHaveLength(0);
      }),
    ),
  );

  it.effect("checks the terminal outcomes before moving work to the next deploy", () =>
    run(
      Effect.gen(function* () {
        const write = (labels: string[]) =>
          dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            createdAt: AT,
            change: {
              kind: "upsert",
              id: "work",
              title: "Work",
              summary: "Ready",
              outcomes: labels.map((label) => ({ label, complete: false })),
            },
          });
        const read = Effect.gen(function* () {
          const project = Option.getOrThrow(
            yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
          );
          return project.assistant!.statuses![0]!;
        });
        const move = (updatedAt: string) =>
          call(
            "status.move",
            { environmentId: SELF, projectId: ACME, statusId: "work", updatedAt, nextDeploy: true },
            Schema.Unknown,
          );
        yield* write(["Started", "In the build", "Tested"]);
        const invalid = yield* read;
        expect((yield* move(invalid.updatedAt)).ok).toBe(false);
        expect(yield* read).toEqual(invalid);
        yield* write(["Started", "Tested", "In the build"]);
        expect((yield* move((yield* read).updatedAt)).ok).toBe(true);
        expect((yield* read).nextDeploy).toBe(true);
      }),
    ),
  );

  it.effect("refuses a remote Status write whose actor does not match", () =>
    run(
      Effect.gen(function* () {
        const outcome = yield* dispatch({
          type: "project.status.set",
          commandId: cid(),
          projectId: ACME,
          actorThreadId: ThreadId.make("someone-else"),
          remoteActor: { ...MINI, threadId: ThreadId.make("mini-assistant") },
          change: { kind: "upsert", id: "x", title: "X", state: "queued", summary: "s" },
          createdAt: AT,
        }).pipe(Effect.result);
        expect(outcome._tag).toBe("Failure");
      }),
    ),
  );

  it.effect("finds the Assistant by name and sends it a held note", () =>
    run(
      Effect.gen(function* () {
        const found = yield* call("thread.find", { ref: "assistant" }, ThreadFindResult);
        expect(found).toEqual({
          ok: true,
          value: { matches: [{ threadId: ASSISTANT, title: "Assistant" }] },
        });
        const note = yield* call(
          "assistant.note",
          { kind: "ping", text: "Deploy is stuck", projectTitle: "Acme" },
          ThreadSendResult,
        );
        expect(note.ok && note.value.threadId).toBe(ASSISTANT);
        const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
          threadId: ASSISTANT,
        });
        expect(messages.at(-1)?.text).toContain("The Acme coordinator (on Mac mini)");
        expect(messages.at(-1)?.text).toContain("Deploy is stuck");
      }),
      true,
    ),
  );

  it.effect(
    "accepts the Assistant machine user reply with persisted provenance and refuses a duplicate answer",
    () =>
      run(
        Effect.gen(function* () {
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            change: {
              kind: "upsert",
              id: "question",
              title: "Approve",
              state: "needs-you",
              summary: "Waiting",
              question: "Proceed?",
              recommendation: "Proceed",
              answer: "Proceed",
            },
            createdAt: AT,
          });
          const input = {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "question",
            openedAt: AT,
            text: "Yes, proceed",
          };
          expect(
            yield* call("status.reply", input, AssistantNeedsYouReplyResult, {
              environmentId: MINI.environmentId,
              label: "Claimed sender label",
            }),
          ).toEqual({
            ok: true,
            value: { queued: false },
          });
          expect((yield* call("status.reply", input, AssistantNeedsYouReplyResult)).ok).toBe(false);
          expect(
            yield* call("status.hold", { ...input, openedAt: "stale" }, StatusHoldResult),
          ).toEqual({ ok: true, value: { recorded: false } });
          const queries = makeAgentPushQueries(yield* SqlClient.SqlClient);
          expect(yield* queries.hasHeldDelivery(ACME_COORD)).toBe(true);
          expect(yield* call("status.hold", input, StatusHoldResult)).toEqual({
            ok: true,
            value: { recorded: true },
          });
          expect(yield* call("status.hold", input, StatusHoldResult)).toEqual({
            ok: true,
            value: { recorded: true },
          });
          expect(yield* queries.hasHeldDelivery(ACME_COORD)).toBe(false);
          const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          });
          expect(messages).toHaveLength(1);
          const source = {
            kind: "remote-user",
            environmentId: MINI.environmentId,
            label: MINI.label,
            threadId: "mini-assistant",
          };
          expect(messages[0]?.source).toEqual(source);
          expect(messages[0]?.text).toContain("Yes, proceed");
          const project = Option.getOrThrow(
            yield* (yield* ProjectionProjectRepository).getById({ projectId: ACME }),
          );
          expect(project.assistant?.statuses?.[0]?.decision).toMatchObject({
            answeredWith: "reply",
            answerSource: source,
          });
        }),
      ),
  );
  it.effect(
    "relays two distinct questions without answering, replays retries, then accepts the button answer",
    () =>
      run(
        Effect.gen(function* () {
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            change: {
              kind: "upsert",
              statusKind: "decide",
              id: "batch",
              title: "Invoice export",
              state: "needs-you",
              summary: "Choose a batch size",
              question: "Start with 20 accounts?",
              recommendation: "Limit the pilot to active accounts.",
              answer: "Start with 20",
              deadline: "2026-11-25T12:00:00.000Z",
            },
            createdAt: AT,
          });
          yield* dispatch({
            type: "project.status.automate",
            commandId: cid(),
            projectId: ACME,
            statusId: "batch",
            openedAt: AT,
            enabled: true,
            createdAt: AT,
          });
          const projects = yield* ProjectionProjectRepository;
          const board = projects
            .getById({ projectId: ACME })
            .pipe(Effect.map((project) => Option.getOrThrow(project).assistant!.statuses));
          const before = yield* board;
          expect(before?.[0]?.decision?.autoAccept?.openedAt).toBe(AT);
          const target = {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "batch",
          };
          const first = {
            ...target,
            questionId: "08b4b918-2274-40eb-bfd7-a9afff7fba9b",
            text: "Which accounts qualify?",
          };
          const second = {
            ...target,
            questionId: "61ec5ff2-52f0-498f-a0cd-ecbd52f51b33",
            text: "Who will notify them?",
          };
          const reply = (input: unknown) =>
            call("status.reply", input, AssistantNeedsYouReplyResult);
          expect((yield* reply(first)).ok).toBe(true);
          expect((yield* reply(first)).ok).toBe(true);
          expect((yield* reply({ ...first, text: "Edited after a lost response" })).ok).toBe(false);
          expect((yield* reply(second)).ok).toBe(true);
          expect(yield* board).toEqual(before);
          expect((yield* reply({ ...target, openedAt: AT, text: "Start with 20" })).ok).toBe(true);
          expect((yield* board)?.[0]?.decision?.answeredWith).toBe("recommendation");
          expect((yield* reply(second)).ok).toBe(true);
          expect(
            (yield* reply({ ...second, questionId: "4acbdf59-51bd-4f42-a8c2-a41130bbf2fb" })).ok,
          ).toBe(false);
          const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          });
          expect(messages).toHaveLength(3);
          expect(new Set(messages.map((m) => m.messageId)).size).toBe(3);
          expect(messages.map((m) => m.text)).toEqual(
            expect.arrayContaining([
              "Re: Invoice export [status:batch]\n\nWhich accounts qualify?",
              "Re: Invoice export [status:batch]\n\nWho will notify them?",
              `Re: Invoice export [status:batch@${Date.parse(AT)}]\n\nStart with 20`,
            ]),
          );
          for (const message of messages)
            expect(message.source).toMatchObject({
              kind: "remote-user",
              environmentId: MINI.environmentId,
              threadId: "mini-assistant",
            });
        }),
      ),
  );

  it.effect(
    "questions a Your move item only through the verified Assistant and live coordinator",
    () =>
      run(
        Effect.gen(function* () {
          yield* dispatch({
            type: "project.status.set",
            commandId: cid(),
            projectId: ACME,
            actorThreadId: ACME_COORD,
            change: {
              kind: "upsert",
              statusKind: "your-move",
              id: "invite",
              title: "Invite the inspector",
              state: "needs-you",
              summary: "Add an inspector",
              action: "Send an invitation to the pilot.",
            },
            createdAt: AT,
          });
          const input = {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "invite",
            questionId: "499d84a5-185d-45ed-82f1-e89037cedace",
            text: "Which email should I use?",
          };
          expect(
            (yield* call("status.reply", input, AssistantNeedsYouReplyResult, {
              environmentId: "another-peer",
              label: "Other",
            })).ok,
          ).toBe(false);
          expect(
            (yield* call(
              "status.reply",
              { ...input, coordinatorThreadId: ASSISTANT },
              AssistantNeedsYouReplyResult,
            )).ok,
          ).toBe(false);
          expect(
            (yield* call("status.reply", { ...input, openedAt: AT }, AssistantNeedsYouReplyResult))
              .ok,
          ).toBe(false);
          expect((yield* call("status.reply", input, AssistantNeedsYouReplyResult)).ok).toBe(true);
          const messages = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          });
          expect(messages.map((m) => m.text)).toEqual([
            "Re: Invite the inspector [status:invite]\n\nWhich email should I use?",
          ]);
        }),
      ),
  );

  it.effect("refuses a confirmed linked peer that does not run the Assistant", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call(
          "status.reply",
          {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "question",
            openedAt: AT,
            text: "Forged user answer",
          },
          AssistantNeedsYouReplyResult,
          {
            environmentId: "env-linked-peer",
            label: "Other linked peer",
          },
        );
        expect(result).toEqual({
          ok: false,
          error: "Only the machine running the Assistant may send a user answer.",
        });
        expect(
          yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          }),
        ).toHaveLength(0);
      }),
    ),
  );

  it.effect("refuses a remote user answer when no linked machine runs the Assistant", () =>
    run(
      Effect.gen(function* () {
        assistantOnMini = false;
        const result = yield* call(
          "status.reply",
          {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "question",
            openedAt: AT,
            text: "Yes",
          },
          AssistantNeedsYouReplyResult,
        );
        expect(result).toEqual({
          ok: false,
          error: "Only the machine running the Assistant may send a user answer.",
        });
      }),
    ),
  );

  it.effect("refuses a remote user answer when this machine runs the Assistant", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call(
          "status.reply",
          {
            environmentId: SELF,
            projectId: ACME,
            coordinatorThreadId: ACME_COORD,
            statusId: "question",
            openedAt: AT,
            text: "Yes",
          },
          AssistantNeedsYouReplyResult,
        );
        expect(result).toEqual({
          ok: false,
          error: "Only the machine running the Assistant may send a user answer.",
        });
      }),
      true,
    ),
  );

  it.effect("refuses an unconfirmed or misrouted user reply without writing", () =>
    run(
      Effect.gen(function* () {
        const input = {
          environmentId: SELF,
          projectId: ACME,
          coordinatorThreadId: ACME_COORD,
          statusId: "question",
          openedAt: AT,
          text: "Yes",
        };
        confirms = false;
        expect((yield* call("status.reply", input, AssistantNeedsYouReplyResult)).ok).toBe(false);
        confirms = true;
        expect(
          (yield* call(
            "status.reply",
            { ...input, environmentId: "env-other" },
            AssistantNeedsYouReplyResult,
          )).ok,
        ).toBe(false);
        expect(
          yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          }),
        ).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "preserves the Reach caller's causal path on a held send and refuses a mismatched sender",
    () =>
      run(
        Effect.gen(function* () {
          const input = {
            threadId: ACME_COORD,
            message: "Reply",
            replyPath: [ACME_COORD, "mini-assistant"],
          };
          expect((yield* call("thread.send", input, ThreadSendResult)).ok).toBe(true);
          const invalid = yield* call(
            "thread.send",
            { ...input, replyPath: ["different"] },
            ThreadSendResult,
          );
          expect(invalid.ok).toBe(false);
          const rows = yield* (yield* ProjectionThreadMessageRepository).listByThreadId({
            threadId: ACME_COORD,
          });
          expect(rows).toHaveLength(1);
          expect(rows[0]?.source).toMatchObject({
            threadId: "mini-assistant",
            replyPath: input.replyPath,
          });
        }),
      ),
  );

  it.effect("sends a thread message and a task handoff as held sends", () =>
    run(
      Effect.gen(function* () {
        const sent = yield* call(
          "thread.send",
          { threadId: ACME_COORD, message: "Ship it" },
          ThreadSendResult,
        );
        expect(sent).toEqual({
          ok: true,
          value: { threadId: ACME_COORD, threadTitle: "Acme", queued: false },
        });
        const handed = yield* call(
          "task.deliver",
          { threadId: ACME_COORD, text: "Task handoff: renew the domain" },
          ThreadSendResult,
        );
        expect(handed.ok).toBe(true);
        const missing = yield* call(
          "thread.send",
          { threadId: "nope", message: "Hi" },
          ThreadSendResult,
        );
        expect(missing).toEqual({
          ok: false,
          error: "There is no live thread 'nope' on this machine.",
        });
      }),
    ),
  );

  it.effect("manages a Project's schedules for the remote Assistant", () =>
    run(
      Effect.gen(function* () {
        const created = yield* call(
          "schedule.create",
          {
            projectId: ACME,
            input: { name: "Standup", prompt: "Post standup", cron: "0 9 * * 1-5" },
          },
          Schema.Struct({ id: Schema.String, enabled: Schema.Boolean }),
        );
        if (!created.ok) throw new Error(created.error);
        expect(created.value.enabled).toBe(false);
        const turnedOn = yield* call(
          "schedule.update",
          { projectId: ACME, input: { id: created.value.id, enabled: true } },
          Schema.Unknown,
        );
        // The Assistant's server did not vouch for a user turn: refused.
        expect(turnedOn.ok).toBe(false);
        const listed = yield* call(
          "schedule.list",
          { projectId: ACME, input: {} },
          Schema.Struct({ schedules: Schema.Array(Schema.Struct({ name: Schema.String })) }),
        );
        expect(listed.ok && listed.value.schedules.map((entry) => entry.name)).toEqual(["Standup"]);
      }),
    ),
  );

  it.effect("runs a write only for a caller its own link can confirm", () =>
    run(
      Effect.gen(function* () {
        const stranger = yield* call(
          "thread.send",
          { threadId: ACME_COORD, message: "hi" },
          ThreadSendResult,
          { environmentId: "env-stranger", label: "Stranger" },
        );
        expect(stranger.ok).toBe(false);
        expect(!stranger.ok && stranger.error).toContain(
          'use Settings, Connections, Agent machines, Add machine with "Let that machine reach this one too" on',
        );
        confirms = false;
        const forged = yield* call(
          "thread.send",
          { threadId: ACME_COORD, message: "hi" },
          ThreadSendResult,
        );
        expect(forged).toEqual({
          ok: false,
          error: "Mac mini did not send this request, so nothing was done.",
        });
        // Reads need no confirmation.
        const read = yield* call("overview", {}, OverviewResult, {
          environmentId: "env-stranger",
          label: "Stranger",
        });
        expect(read.ok).toBe(true);
      }),
    ),
  );

  it.effect("proves nothing was sent when the calling machine does not answer the check", () =>
    run(
      Effect.gen(function* () {
        const host = yield* makeReachHost;
        const ask = host.handle(
          {
            op: "thread.send",
            requestId: "silent1234",
            caller: { ...MINI, threadId: "mini-assistant", threadTitle: "Assistant" },
            input: { threadId: ACME_COORD, message: "hi" },
          },
          { subject: "agent-machine:env-mini" },
        );
        confirmFailure = "timeout: no answer";
        const refused = yield* ask;
        confirmFailure = undefined;
        expect(refused).toMatchObject({
          ok: false,
          unsent: true,
          retry: true,
          error: expect.stringMatching(/Mac mini.*nothing was sent/),
        });
        // Nothing was spent, so the same request goes through once it answers.
        expect((yield* ask).ok).toBe(true);
      }),
    ),
  );

  it.effect("asks to confirm the exact request, and accepts each id once", () =>
    run(
      Effect.gen(function* () {
        confirmsAsked.length = 0;
        const input = { threadId: ACME_COORD, message: "hi" };
        const first = yield* call("thread.send", input, ThreadSendResult, MINI, "replay123");
        expect(first.ok).toBe(true);
        expect(confirmsAsked).toEqual([
          {
            requestId: "replay123",
            op: "thread.send",
            inputHash: reachInputHash(input),
            receiver: SELF,
          },
        ]);
        // The confirmation never reuses a recent "offline" verdict for the caller.
        expect(scripted.calls.findLast((entry) => entry.op === "confirm")?.fresh).toBe(true);
        // The same message again gets its outcome, and still only for the machine that sent it.
        const messages = Effect.flatMap(ProjectionThreadMessageRepository, (repository) =>
          repository.listByThreadId({ threadId: ACME_COORD }),
        );
        const sent = (yield* messages).length;
        expect(yield* call("thread.send", input, ThreadSendResult, MINI, "replay123")).toEqual(
          first,
        );
        expect(confirmsAsked).toHaveLength(2);
        confirms = false;
        expect(
          yield* call("thread.send", input, ThreadSendResult, MINI, "replay123"),
        ).toMatchObject({ ok: false });
        confirms = true;
        // Another message under the same id is refused.
        const other = { ...input, message: "something else" };
        expect(yield* call("thread.send", other, ThreadSendResult, MINI, "replay123")).toEqual({
          ok: false,
          error: "This request was already used for something else.",
        });
        expect(yield* messages).toHaveLength(sent);
        // Every other write keeps accepting an id once, without asking again.
        const asked = confirmsAsked.length;
        const status = { projectId: ACME, input: {}, note: false };
        yield* call("status.setNonDecision", status, Schema.Unknown, MINI, "replay456");
        expect(
          yield* call("status.setNonDecision", status, Schema.Unknown, MINI, "replay456"),
        ).toEqual({ ok: false, error: "This request was already used." });
        expect(confirmsAsked).toHaveLength(asked + 1);
      }),
    ),
  );

  it.effect("remembers a message across a restart, and never runs one that was withdrawn", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const input = { threadId: ACME_COORD, message: "hi" };
        const send = (requestId: string, message = input) =>
          Effect.gen(function* () {
            // A new host has no memory of the last one: only the database is left.
            const host = yield* makeReachHost;
            return yield* host.handle(
              {
                op: "thread.send",
                requestId,
                caller: { ...MINI, threadId: "mini-assistant", threadTitle: "Assistant" },
                input: message,
              },
              { subject: "agent-machine:env-mini" },
            );
          });
        const outcomeOf = (requestId: string, close = false) =>
          call(
            "outcome",
            { requestId, op: "thread.send", inputHash: reachInputHash(input), close },
            Schema.Unknown,
          ).pipe(Effect.map((answer) => (answer.ok ? answer.value : answer)));
        const messages = Effect.flatMap(ProjectionThreadMessageRepository, (repository) =>
          repository.listByThreadId({ threadId: ACME_COORD }),
        );
        const before = (yield* messages).length;

        const first = yield* send("restart1");
        expect(first.ok).toBe(true);
        expect(yield* send("restart1")).toEqual(first);
        expect(yield* outcomeOf("restart1")).toEqual({ state: "done", response: first });
        expect(yield* messages).toHaveLength(before + 1);

        // It was delivered, but the server stopped before it noted the outcome.
        yield* sql`UPDATE orchestration_command_receipts
          SET status = 'running', error = json_remove(error, '$.response')
          WHERE command_id = 'cp-reach:env-mini:restart1'`;
        expect(yield* outcomeOf("restart1")).toEqual({ state: "interrupted" });
        expect((yield* send("restart1")).ok).toBe(true);
        expect(yield* messages).toHaveLength(before + 1);

        // Asking changes nothing; closing keeps a late copy from ever running.
        expect(yield* outcomeOf("late1234")).toEqual({ state: "unknown" });
        expect(yield* outcomeOf("late1234", true)).toEqual({ state: "unknown" });
        expect(yield* send("late1234")).toMatchObject({ ok: false, unsent: true });
        expect(yield* messages).toHaveLength(before + 1);
        confirms = false;
        expect(yield* outcomeOf("restart1")).toMatchObject({ ok: false });
      }),
    ),
  );

  it.effect(
    "a request that could not be confirmed is not spent, so it can be confirmed again",
    () =>
      run(
        Effect.gen(function* () {
          confirmsAsked.length = 0;
          const input = { threadId: ACME_COORD, message: "hi" };
          confirms = false;
          const refused = yield* call("thread.send", input, ThreadSendResult, MINI, "retry1234");
          expect(refused.ok).toBe(false);
          confirms = true;
          const accepted = yield* call("thread.send", input, ThreadSendResult, MINI, "retry1234");
          expect(accepted.ok).toBe(true);
          expect(confirmsAsked).toHaveLength(2);
        }),
      ),
  );

  it.effect("a token tagged for one machine cannot speak for another", () =>
    run(
      Effect.gen(function* () {
        const input = { threadId: ACME_COORD, message: "hi" };
        const spoofed = yield* call(
          "thread.send",
          input,
          ThreadSendResult,
          MINI,
          "spoof12345",
          "agent-machine:env-other",
        );
        expect(spoofed).toEqual({ ok: false, error: "This link belongs to another machine." });
      }),
    ),
  );

  it.effect("link back needs a token tagged for the machine asking", () =>
    run(
      Effect.gen(function* () {
        const untagged = yield* call(
          "link.back",
          { pairingUrl: "http://127.0.0.1:47799/pair#token=ABCDEF123456" },
          Schema.Unknown,
          { environmentId: "env-new", label: "New Mac" },
          "linkback1",
          "agent-machine-link",
        );
        expect(untagged.ok).toBe(false);
        if (!untagged.ok) expect(untagged.error).toContain("tagged for the machine asking");
      }),
    ),
  );

  it.effect("confirms only requests this machine sent to the machine asking", () =>
    run(
      Effect.gen(function* () {
        noteSent({ requestId: "sent1", op: "status.set", inputHash: "h", receiver: "env-mini" }, 0);
        const asked = (receiver: string) =>
          call(
            "confirm",
            { requestId: "sent1", op: "status.set", inputHash: "h", receiver },
            ConfirmResult,
          );
        // The Mac mini asks about a request this machine sent it: yes.
        expect(yield* asked("env-mini")).toEqual({ ok: true, value: { sent: true } });
        // Another machine relaying it, or a mismatched receiver, gets no.
        expect(
          yield* call(
            "confirm",
            { requestId: "sent1", op: "status.set", inputHash: "h", receiver: "env-mini" },
            ConfirmResult,
            { environmentId: "env-stranger", label: "Stranger" },
          ),
        ).toEqual({ ok: true, value: { sent: false } });
        expect(yield* asked("env-stranger")).toEqual({ ok: true, value: { sent: false } });
      }),
    ),
  );

  it.effect("refuses an unknown Project", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call("status.list", { projectId: "nope" }, Schema.Unknown);
        expect(result).toEqual({ ok: false, error: "'nope' is not a Project on this machine." });
      }),
    ),
  );

  it.effect("merges a linked machine's Memory Ledger and answers with its own", () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const make = () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "reach-ledger-"));
        const caller = new LedgerWriter({ root: await make(), machine: "mini" });
        await caller.open();
        await caller.record({
          scope: "global",
          type: "preference",
          title: "No em dashes",
          body: "Never use em dashes.",
          recordedBy: "test",
          status: "current",
        });
        return { caller, calleeRoot: await make() };
      }),
      ({ caller, calleeRoot }) =>
        run(
          Effect.gen(function* () {
            const bundle = (yield* Effect.promise(() => caller.createBundle())).toString("base64");
            const result = yield* call("memory.sync", { bundle }, MemorySyncResult);
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.value.commit).not.toBeNull();
            const titles = (yield* Effect.promise(() => listCurrent(calleeRoot))).map(
              (m) => m.title,
            );
            expect(titles).toEqual(["No em dashes"]);
            const back = yield* Effect.promise(() =>
              caller.mergeBundle(Buffer.from(result.value.bundle, "base64"), "MacBook"),
            );
            expect(back.resolved).toEqual([]);
          }).pipe(Effect.provide(MemoryLedger.layerForRoot(calleeRoot))),
        ),
      ({ caller, calleeRoot }) =>
        Effect.promise(async () => {
          const root = caller.rootDir;
          await caller.close();
          await NodeFSP.rm(root, { recursive: true, force: true });
          await NodeFSP.rm(calleeRoot, { recursive: true, force: true });
        }),
    ),
  );

  it.effect("refuses a Memory Ledger sync when this server has no ledger", () =>
    run(
      Effect.gen(function* () {
        const result = yield* call("memory.sync", { bundle: "AAAA" }, MemorySyncResult);
        expect(result).toEqual({ ok: false, error: "This machine has no Memory Ledger." });
      }),
    ),
  );
});

const toWire = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** Strings close to an id that must not find it, including every kind of outer space. */
const nearIds = (id: string) => [
  ...[" ", "\t", "\n", "\r\n", "\u00a0", "\u2003", "\u2028", "\u3000", "\ufeff"].flatMap(
    (space) => [`${space}${id}`, `${id}${space}`],
  ),
  "",
  " ",
  "\ufeff",
  id.toUpperCase(),
  `${id}\u0000`,
  `${id}\u200b`,
  `${id}\u0301`,
  `${id}\ud800`,
];

/**
 * More Projects and threads around `seed(true)`: settled, archived, deleted and missing ones,
 * old copies of the Assistant, and more plain threads than the overview lists.
 */
const seedMixed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = (minute: number) => `2026-11-21T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const project = (id: string, createdAt: string, assistant: object | null, deleted = false) =>
    sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, assistant_json, created_at, updated_at, deleted_at)
      VALUES (${id}, ${`Title ${id}`}, ${`/tmp/${id}`}, '[]',
        ${assistant === null ? null : toWire(assistant)}, ${createdAt}, ${createdAt},
        ${deleted ? AT : null})`;
  const thread = (
    id: string,
    projectId: string,
    state: "live" | "settled" | "archived" | "deleted" = "live",
    title = `Title ${id}`,
    updatedAt = at(0),
  ) =>
    sql`INSERT INTO projection_threads
      (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
       created_at, updated_at, settled_at, settled_override, archived_at, deleted_at)
      VALUES (${id}, ${projectId}, ${title}, '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', ${at(0)}, ${updatedAt}, ${state === "settled" ? AT : null},
        ${state === "settled" ? "settled" : null}, ${state === "archived" ? AT : null},
        ${state === "deleted" ? AT : null})`;
  // Older than the live Assistant, so a read that forgets either filter finds these first.
  const older = "2026-01-01T00:00:00.000Z";
  const global = { scope: "global", coordinatorThreadId: "old-assistant" };
  yield* project("old-deleted-home", older, global, true);
  yield* project("old-archived-home", older, { ...global, archivedAt: AT });
  yield* thread("old-assistant", "old-deleted-home");
  for (const state of ["live", "settled", "archived", "deleted"] as const) {
    yield* project(`p-${state}`, at(1), { coordinatorThreadId: `coord-${state}` });
    yield* thread(`coord-${state}`, `p-${state}`, state);
    yield* thread(`agent-${state}`, ACME, state);
    yield* thread(`plain-${state}`, "workspace", state, "Same title", at(59));
  }
  yield* project("p-missing", at(1), { coordinatorThreadId: "coord-missing" });
  yield* project("marker-archived", at(1), {
    coordinatorThreadId: "coord-live",
    archivedAt: AT,
  });
  yield* project("marker-retired", at(1), { coordinatorThreadId: "coord-live", retiredAt: AT });
  yield* project("row-deleted", at(1), { coordinatorThreadId: "coord-live" }, true);
  yield* project("workspace", at(2), null);
  yield* project("a-workspace", at(3), null);
  yield* project("deleted-workspace", at(3), null, true);
  yield* thread("a-plain", "a-workspace", "live", "same TITLE", at(59));
  yield* thread("orphan", "deleted-workspace", "live", "Same title", at(59));
  for (let index = 0; index < 25; index += 1)
    yield* thread(`many-${index}`, "workspace", "live", `Many ${index}`, at(index % 7));
  // The last agent belongs to another Project, so it gets no title on this board.
  const agents = ["live", "settled", "archived", "deleted", "missing"].map(
    (name) => `agent-${name}`,
  );
  const statuses = [
    { id: "row", state: "working", agents: [ACME_COORD, ...agents, "coord-settled"] },
    { id: "second", state: "queued", agents: ["agent-settled"] },
  ].map((row) => ({ ...row, title: row.id, summary: "Made up", updatedAt: AT }));
  yield* sql`UPDATE projection_projects
    SET assistant_json = json_set(assistant_json, '$.statuses', json(${toWire(statuses)}))
    WHERE project_id = ${ACME}`;
  // The list trims titles, and SQLite stores a lone surrogate as U+FFFD.
  yield* sql`UPDATE projection_threads SET title = ' ' || title || ' '
    WHERE thread_id IN ('coord-live', 'coord-settled', 'agent-settled')`;
  yield* project("acme\ufffd", at(1), { coordinatorThreadId: "coord-live\ufffd" });
  yield* thread("coord-live\ufffd", "acme\ufffd");
});

/** The answer exactly as it goes on the wire. */
const wire = (op: ReachOp, input: unknown) =>
  Effect.gen(function* () {
    const host = yield* makeReachHost;
    const response = yield* host.handle(
      {
        op,
        requestId: `wire${(request += 1)}xyz`,
        caller: { ...MINI, threadId: "mini-assistant", threadTitle: "Assistant" },
        input,
      },
      { subject: `agent-machine:${MINI.environmentId}` },
    );
    return toWire(response);
  });

/** Runs with a snapshot service that refuses to load the full thread list. */
const withoutFullList = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const snapshots = yield* ProjectionSnapshotQuery;
    return yield* effect.pipe(
      Effect.provideService(ProjectionSnapshotQuery, {
        ...snapshots,
        getShellSnapshot: (options) =>
          options?.unsettledOnly === true
            ? snapshots.getShellSnapshot(options)
            : Effect.die(new Error("full thread list read")),
      }),
    );
  });

const ok = (result: unknown) => toWire({ ok: true, result });
const refused = (error: string) => toWire({ ok: false, error });

describe("ReachHost reads", () => {
  for (const withAssistant of [true, false]) {
    it.effect(
      `answers as the full thread list would, ${withAssistant ? "with" : "without"} an Assistant`,
      () =>
        run(
          Effect.gen(function* () {
            yield* seedMixed;
            const full = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
            const home = findGlobalAssistantProject(full.projects);
            expect(home?.id).toBe(withAssistant ? HOME : undefined);

            expect(yield* withoutFullList(wire("describe", {}))).toBe(
              ok({
                environmentId: SELF,
                label: "MacBook",
                linked: ["env-mini", "env-linked-peer"],
                assistant:
                  home === undefined
                    ? null
                    : {
                        threadId: home.assistant!.coordinatorThreadId,
                        projectId: home.id,
                        createdAt: home.createdAt,
                      },
              }),
            );

            const overview = {
              snapshotSequence: full.snapshotSequence,
              projects: overviewProjectsOf(full),
              workspaces: overviewWorkspacesOf(full),
            };
            // The data must cover what a smaller read could lose.
            expect(
              overview.projects.map(({ projectId, coordinatorPhase }) => [
                projectId,
                coordinatorPhase,
              ]),
            ).toEqual([
              [ACME, "idle"],
              ["acme\ufffd", "idle"],
              ["p-archived", "missing"],
              ["p-deleted", "missing"],
              ["p-live", "idle"],
              ["p-missing", "missing"],
              ["p-settled", "idle"],
            ]);
            expect(overview.projects[0]!.agentTitles).toEqual({
              [ACME_COORD]: "Acme",
              "agent-live": "Title agent-live",
              "agent-settled": "Title agent-settled",
            });
            expect(overview.workspaces).toHaveLength(20);
            expect(yield* withoutFullList(wire("overview", {}))).toBe(ok(overview));

            const refs = [
              "Assistant",
              "assistant",
              "Same title",
              "Title coord-settled",
              "Title coord-live",
              "Many 3",
              "nothing",
              "",
            ];
            for (const ref of refs) {
              const own = full.threads.find(
                (entry) => entry.id === home?.assistant?.coordinatorThreadId,
              );
              const matches =
                ref.toLowerCase() === "assistant" && own !== undefined
                  ? [own]
                  : full.threads.filter(
                      (entry) =>
                        entry.settledAt == null &&
                        entry.title.localeCompare(ref, undefined, { sensitivity: "accent" }) === 0,
                    );
              expect(yield* withoutFullList(wire("thread.find", { ref })), ref).toBe(
                ok({ matches: matches.map(({ id, title }) => ({ threadId: id, title })) }),
              );
            }

            const requests = [
              ...full.threads.map((entry) => entry.id as string),
              "coord-archived",
              "coord-deleted",
              "coord-missing",
              ...nearIds("coord-live"),
              "orphan",
              "coord-live",
            ].map((threadId, index) => ({ threadId, messageId: `m${index}` }));
            const answered = [requests[0]!, requests.find((r) => r.threadId === "coord-archived")!];
            const sql = yield* SqlClient.SqlClient;
            for (const entry of answered)
              yield* sql`INSERT INTO projection_thread_activities
                (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
                VALUES (${agentPushId(entry.threadId, entry.messageId)}, ${entry.threadId}, 'info',
                  ${REACH_RESULT_ACTIVITY_KIND}, 'Answer', '{"text":"Done"}', ${AT})`;
            const titleOf = (id: string) => full.threads.find((entry) => entry.id === id)?.title;
            expect(yield* withoutFullList(wire("results", { requests }))).toBe(
              ok({
                results: answered.map((entry) => ({
                  ...entry,
                  threadTitle: titleOf(entry.threadId) ?? "Coordinator",
                  text: "Done",
                })),
                lost: requests.filter(
                  (entry) => !answered.includes(entry) && titleOf(entry.threadId) === undefined,
                ),
              }),
            );

            for (const id of [
              ...full.projects.map((entry) => entry.id as string),
              "row-deleted",
              "old-deleted-home",
              "nope",
              ...nearIds(ACME),
            ]) {
              const project = full.projects.find((entry) => entry.id === id);
              const allowed = project !== undefined && isReachableProject(project);
              const missing = refused(`'${id}' is not a Project on this machine.`);
              const list = yield* withoutFullList(wire("status.list", { projectId: id }));
              const schedules = yield* withoutFullList(
                wire("schedule.list", { projectId: id, input: {} }),
              );
              if (allowed) {
                expect(list, id).toContain('"ok":true');
                expect(schedules, id).toBe(ok({ schedules: [] }));
              } else {
                expect(list, id).toBe(missing);
                expect(schedules, id).toBe(missing);
              }
              const ask = yield* withoutFullList(
                wire("ask", { askId: "abc123def456", projectId: id, question: "?" }),
              );
              const coordinatorId = project?.assistant?.coordinatorThreadId;
              if (!allowed) expect(ask, id).toBe(missing);
              else if (!full.threads.some((entry) => entry.id === coordinatorId))
                expect(ask, id).toBe(refused("Its coordinator thread is gone."));
              else expect(ask, id).not.toContain("coordinator thread is gone");
            }
          }),
          withAssistant,
        ),
    );
  }

  it.effect("keeps the phase and failed answers of a settled coordinator", () =>
    run(
      Effect.gen(function* () {
        yield* seedMixed;
        const sql = yield* SqlClient.SqlClient;
        const status = {
          id: "q",
          title: "Q",
          state: "needs-you",
          summary: "Made up",
          updatedAt: AT,
          decision: {
            question: "Go?",
            recommendation: "Go",
            openedAt: AT,
            answeredAt: AT,
            answerMessageId: "answer-1",
          },
        };
        const quiet = {
          revision: 1,
          updatedAt: AT,
          decisions: [],
          activity: [],
          activeCount: 0,
          readRevision: 0,
          alertIds: [],
          history: [],
          items: [
            {
              id: "i",
              projectId: "p-settled",
              statusId: "q",
              answerMessageId: "answer-1",
              text: "Failed",
              kind: "failed",
              updatedAt: AT,
            },
          ],
        };
        yield* sql`UPDATE projection_projects
          SET assistant_json = json_set(assistant_json, '$.statuses', json(${toWire([status])}))
          WHERE project_id = 'p-settled'`;
        yield* sql`UPDATE projection_threads
          SET quiet_thread_json = ${toWire(quiet)}, pending_user_input_count = 1
          WHERE thread_id = 'coord-settled'`;
        const full = yield* (yield* ProjectionSnapshotQuery).getShellSnapshot();
        const projects = overviewProjectsOf(full);
        const settled = projects.find((entry) => entry.projectId === "p-settled");
        expect(settled?.coordinatorPhase).toBe("waiting_for_input");
        expect(settled?.failedAnswerIds).toEqual(["answer-1"]);
        expect(yield* withoutFullList(wire("overview", {}))).toBe(
          ok({
            snapshotSequence: full.snapshotSequence,
            projects,
            workspaces: overviewWorkspacesOf(full),
          }),
        );

        yield* sql`UPDATE projection_threads SET settled_at = ${AT}, settled_override = 'settled'
          WHERE thread_id = ${ASSISTANT}`;
        expect(yield* withoutFullList(wire("thread.find", { ref: "Assistant" }))).toBe(
          ok({ matches: [{ threadId: ASSISTANT, title: "Assistant" }] }),
        );
        yield* sql`UPDATE projection_threads SET archived_at = ${AT} WHERE thread_id = ${ASSISTANT}`;
        expect(yield* withoutFullList(wire("thread.find", { ref: "Assistant" }))).toBe(
          ok({ matches: [] }),
        );
      }),
      true,
    ),
  );

  it.effect("ignores a damaged row it does not need and refuses on one it does", () =>
    run(
      Effect.gen(function* () {
        yield* seedMixed;
        const sql = yield* SqlClient.SqlClient;
        const failed = refused("Could not read this machine's Projects.");
        const damage = (id: string) =>
          sql`UPDATE projection_threads SET model_selection_json = 'broken' WHERE thread_id = ${id}`;
        yield* damage("plain-settled"); // settled and named by nobody
        expect(yield* wire("overview", {})).toContain('"ok":true');
        yield* damage("agent-settled"); // on Acme's board, which only needs its title
        expect(yield* wire("overview", {})).toContain('"agent-settled":"Title agent-settled"');
        yield* damage("coord-settled"); // a coordinator, needed whole
        expect(yield* wire("overview", {})).toBe(failed);
        yield* damage("many-1"); // unsettled, unrelated
        expect(yield* wire("status.list", { projectId: ACME })).toContain('"ok":true');
        expect(yield* wire("thread.find", { ref: "Many 3" })).toBe(failed);
        yield* sql`UPDATE projection_projects SET assistant_json = 'broken' WHERE project_id = 'p-live'`;
        expect(yield* wire("status.list", { projectId: "p-live" })).toBe(failed);
        expect(yield* wire("describe", {})).toBe(failed);
      }),
      true,
    ),
  );

  it.effect("runs asks, Status writes and notes without the full thread list", () =>
    run(
      withoutFullList(
        Effect.gen(function* () {
          // Titles come back trimmed, as the list returned them.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE projection_projects SET title = ' ' || title || ' '`;
          yield* sql`UPDATE projection_threads SET title = ' ' || title || ' '`;
          expect(yield* call("thread.find", { ref: "Assistant" }, Schema.Unknown)).toEqual({
            ok: true,
            value: { matches: [{ threadId: ASSISTANT, title: "Assistant" }] },
          });
          const asked = yield* call(
            "ask",
            { askId: "abc123def456", projectId: ACME, question: "What is blocked?" },
            AskResult,
          );
          expect(asked.ok && asked.value).toMatchObject({
            projectId: ACME,
            title: "Acme",
            coordinatorThreadId: ACME_COORD,
            startedNow: true,
          });
          const set = {
            input: { id: "row", title: "Row", state: "working", kind: "in-progress", summary: "s" },
            note: false,
          };
          expect(
            yield* call("status.set", { projectId: ACME, ...set }, Schema.Unknown),
          ).toMatchObject({ ok: true });
          expect(yield* call("status.set", { projectId: HOME, ...set }, Schema.Unknown)).toEqual({
            ok: false,
            error: `'${HOME}' is not a Project on this machine.`,
          });
          const note = { kind: "message", text: "Hello", projectTitle: null };
          expect((yield* call("assistant.note", note, ThreadSendResult)).ok).toBe(true);
          expect(yield* call("status.history", {}, Schema.Unknown)).toEqual({
            ok: false,
            error: "Only the machine running the Assistant may send a user answer.",
          });
        }),
      ),
      true,
    ),
  );

  it.effect("says that it could not read the Projects when a read fails", () =>
    run(
      Effect.gen(function* () {
        yield* seedMixed;
        const snapshots = yield* ProjectionSnapshotQuery;
        const projects = yield* ProjectionProjectRepository;
        const failure = Effect.fail(
          new PersistenceSqlError({ operation: "made up", detail: "disk I/O error" }),
        );
        const set = {
          id: "row",
          title: "Row",
          state: "working",
          kind: "in-progress",
          summary: "s",
        };
        const requests = [{ threadId: ACME_COORD, messageId: "m" }];
        const ask = { askId: "abc123def456", projectId: ACME, question: "?" };
        const note = { kind: "message", text: "Hello", projectTitle: null };
        const failing = {
          list: { getShellSnapshot: () => failure },
          project: { getProjectShellById: () => failure },
          thread: { getThreadRuntimeContext: () => failure },
          coordinator: { getThreadShellById: () => failure },
          rows: {},
        };
        const cases: ReadonlyArray<readonly [ReachOp, unknown, keyof typeof failing]> = [
          ["describe", {}, "rows"],
          ["assistant.note", note, "rows"],
          ["status.history", {}, "rows"],
          ["thread.find", { ref: "Assistant" }, "rows"],
          ["thread.find", { ref: "Assistant" }, "thread"],
          ["thread.find", { ref: "Same title" }, "list"],
          ["overview", {}, "list"],
          ["overview", {}, "coordinator"],
          ["results", { requests }, "thread"],
          ["ask", ask, "project"],
          ["ask", ask, "thread"],
          ["status.list", { projectId: ACME }, "project"],
          ["status.set", { projectId: ACME, input: set, note: false }, "project"],
          ["schedule.list", { projectId: ACME, input: {} }, "project"],
        ];
        for (const [op, input, broken] of cases) {
          const answer = yield* wire(op, input).pipe(
            Effect.provideService(ProjectionSnapshotQuery, { ...snapshots, ...failing[broken] }),
            Effect.provideService(ProjectionProjectRepository, {
              ...projects,
              ...(broken === "rows" ? { listAll: () => failure } : {}),
            }),
          );
          expect(answer, `${op} with ${broken}`).toBe(
            refused("Could not read this machine's Projects."),
          );
        }
      }),
      true,
    ),
  );
});

describe("proof that nothing was sent", () => {
  const decode = Schema.decodeUnknownSync(ReachResponse);
  // The failure branch as servers before 0.0.142 declare it.
  const legacy = Schema.Struct({ ok: Schema.Literal(false), error: Schema.String });

  it("reads and writes across versions", () => {
    const current = { ok: false, error: "Refused", unsent: true };
    expect(decode(current)).toEqual(current);
    expect(decode({ ok: false, error: "Refused" })).toEqual({ ok: false, error: "Refused" });
    expect(Schema.decodeUnknownSync(legacy)(current)).toEqual({ ok: false, error: "Refused" });
  });
});
