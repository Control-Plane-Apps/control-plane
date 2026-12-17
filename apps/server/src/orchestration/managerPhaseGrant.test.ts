import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ManagerPhaseApproval,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/unstable/http/Etag";
import * as HttpPlatform from "effect/unstable/http/HttpPlatform";
import * as HttpRouter from "effect/unstable/http/HttpRouter";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { AgentAdmission } from "../agentMachines/admission.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { AGENT_FIRST_MESSAGE_PREFIX } from "./agentProtocol.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";
const encodeRequestBody = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const BaseEngineLayer = OrchestrationEngineLive.pipe(
  Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
  Layer.provideMerge(ThreadBackgroundLiveness.layer),
  Layer.provide(ThreadPlanProgress.layer),
  Layer.provideMerge(OrchestrationProjectionPipelineLive),
  Layer.provide(OrchestrationEventStoreLive),
  Layer.provide(OrchestrationCommandReceiptRepositoryLive),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "manager-phase-grant-" })),
  Layer.provideMerge(NodeServices.layer),
);

const EngineLayer = BaseEngineLayer.pipe(
  Layer.provideMerge(
    Layer.mock(AgentAdmission)({
      refill: { notify: Effect.void, retry: (attempt) => attempt },
      reserve: () => Effect.succeed(() => Effect.succeed(null)),
      reconcile: () => Effect.succeed(false),
    }),
  ),
);

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

const managerId = ThreadId.make("manager");
const approval: ManagerPhaseApproval = {
  projectId: PROJECT,
  managerId,
  assignmentId: "task",
  phaseId: "review",
  destinationId: "local",
  action: "Review",
  results: [{ workerId: ThreadId.make("worker"), requestId: MessageId.make("request") }],
};
const command = {
  type: "thread.turn.start",
  commandId: CommandId.make("decision"),
  threadId: COORDINATOR,
  message: {
    messageId: MessageId.make("decision"),
    role: "user",
    text: "Continue",
    attachments: [],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdAt: NOW,
} satisfies OrchestrationCommand;

const setup = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("project"),
    projectId: PROJECT,
    title: "Project",
    workspaceRoot: "/tmp/grant",
    createdAt: NOW,
  });
  for (const threadId of [COORDINATOR, managerId]) {
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-" + threadId),
      projectId: PROJECT,
      threadId,
      title: threadId,
      modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: NOW,
      ...(threadId === managerId ? { createdByThreadId: COORDINATOR } : {}),
    });
    if (threadId === COORDINATOR) {
      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("marker"),
        projectId: PROJECT,
        assistant: { coordinatorThreadId: COORDINATOR },
      });
    }
  }
  yield* engine.dispatch({
    type: "thread.pin",
    commandId: CommandId.make("pin"),
    threadId: managerId,
  });
  return engine;
});

for (const [name, original, replay] of [
  ["add approval to an ordinary receipt", undefined, approval],
  ["omit the original approval", approval, undefined],
  ["change destination", approval, { ...approval, destinationId: "other" }],
  ["change assignment", approval, { ...approval, assignmentId: "other" }],
  ["change the action", approval, { ...approval, action: "Deploy" }],
  ["change the phase", approval, { ...approval, phaseId: "other" }],
  [
    "change prerequisites",
    approval,
    {
      ...approval,
      results: [{ workerId: ThreadId.make("worker"), requestId: MessageId.make("other") }],
    },
  ],
  ["replay exactly", approval, approval],
] as const) {
  it.effect("accepted coordinator command: " + name, () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const dispatch = (grant?: ManagerPhaseApproval) =>
        engine.dispatch(command, grant ? { managerPhaseApproval: grant } : undefined);
      const first = yield* dispatch(original);
      const phases = yield* sql`SELECT * FROM manager_phases`;
      assert.strictEqual(phases.length, original ? 1 : 0);
      const events = yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`;
      const result = yield* Effect.result(dispatch(replay));
      assert.deepStrictEqual(yield* sql`SELECT * FROM manager_phases`, phases);
      assert.deepStrictEqual(yield* dispatch(original), first);
      assert.deepStrictEqual(
        yield* sql`SELECT sequence FROM orchestration_events ORDER BY sequence`,
        events,
      );
      if (original === replay) {
        if (result._tag === "Failure") return assert.fail("Expected replay to succeed");
        assert.deepStrictEqual(result.success, first);
      } else assert.strictEqual(result._tag, "Failure");
    }).pipe(Effect.provide(EngineLayer)),
  );
}

class PeerApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

for (const endpoint of ["dispatch", "agent-start", "estimated-agent-start"]) {
  it.effect("rejects manager approval before HTTP " + endpoint + " dispatch", () =>
    Effect.gen(function* () {
      const engine = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      let calls = 0;
      const routes = HttpApiBuilder.layer(PeerApi).pipe(
        Layer.provide(orchestrationHttpApiLayer),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (request) =>
            request.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("peer"),
                subject: "peer",
                method: "bearer-access-token",
                scopes: new Set(["orchestration:operate"] as const),
              }),
            ),
          ),
        ),
        Layer.provide(
          Layer.mock(OrchestrationEngineService)({
            dispatch: (payload, options) => {
              calls++;
              return engine.dispatch(payload, options);
            },
          }),
        ),
        Layer.provide(Layer.mock(ProjectCloneTracker)({})),
        Layer.provide(Layer.mock(ProviderRegistry)({})),
        Layer.provide(Layer.mock(GitVcsDriver)({})),
        Layer.provide(Layer.succeed(ProjectionSnapshotQuery, yield* ProjectionSnapshotQuery)),
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
        Layer.provideMerge(Layer.succeed(ServerConfig, yield* ServerConfig)),
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provideMerge(NodeServices.layer),
      );
      const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const peerCommand = {
        ...command,
        message: { ...command.message, messageId: AGENT_FIRST_MESSAGE_PREFIX + "peer" },
      };
      const post = (payload: unknown) =>
        Effect.promise(() =>
          web.handler(
            new Request("http://localhost/api/orchestration/" + endpoint, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeRequestBody(
                endpoint === "estimated-agent-start"
                  ? { command: payload, estimate: { workload: "review", bytes: 1, millicores: 1 } }
                  : payload,
              ),
            }),
          ),
        );
      const response = yield* post({ ...peerCommand, managerPhaseApproval: approval });
      assert.deepStrictEqual(
        { status: response.status, calls, phases: yield* sql`SELECT * FROM manager_phases` },
        { status: 400, calls: 0, phases: [] },
      );
      const ordinary = yield* post(peerCommand);
      assert.strictEqual(ordinary.status, 200);
      assert.strictEqual(calls, 1);
    }).pipe(Effect.scoped, Effect.provide(EngineLayer)),
  );
}
