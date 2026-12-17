import { CPU_SHORTAGE, MEMORY_SHORTAGE } from "../agentMachines/admissionRefill.ts";
import { AgentLineage } from "./agentLineage.ts";
import { livePhaseDelivery } from "./managerPhaseDelivery.ts";
import { managerPhases } from "./managerPhases.ts";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { replaceDecision } from "../../scripts/publish-agent-capacity.ts";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { admissionLayer } from "../agentMachines/admission.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentCompletionReactor from "./AgentCompletionReactor.ts";
import { OrchestrationEngineLive } from "./Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "./ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "./ThreadPlanProgress.ts";

const encodeDecision = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const peak = 256 * 1024 ** 2;
const environmentId = EnvironmentId.make("reactor-test");

const publish = (bytes: number, millicores: number) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig;
    const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
    replaceDecision(
      path.join(stateDir, "agent-capacity.json"),
      encodeDecision({
        environmentId,
        machine: "fixture",
        boot: "fixture",
        generation: "test",
        execution: { worker: true, manager: true, standing: true },
        sampledAt,
        expiresAt: sampledAt + 15_000,
        state: "admit",
        available: { bytes, millicores },
        projects: { [PROJECT]: { bytes: peak, millicores: 500 } },
        accounted: {},
      }),
    );
  });
// A fresh in-memory database per test.
const withEngineDependencies = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
    Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
    Layer.provideMerge(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provideMerge(OrchestrationProjectionPipelineLive),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-completion-reactor-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
const EngineLayer = withEngineDependencies(
  OrchestrationEngineLive.pipe(
    Layer.provideMerge(
      admissionLayer.pipe(
        Layer.provide(
          Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
        ),
      ),
    ),
  ),
);

const NOW = "2026-09-28T12:00:00.000Z";
const PROJECT = ProjectId.make("project-personal");
const COORDINATOR = ThreadId.make("coordinator");
const CODEX = ProviderInstanceId.make("codex");

it.effect(
  "refills independent approvals across reactor rebuilds within remaining CPU and memory",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const creators = new Map<ThreadId, ThreadId>();
      let counter = 0;
      const nextId = (label: string) => `test:${label}:${++counter}`;
      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const dispatch = (command: OrchestrationCommand) =>
        engine.dispatch(command).pipe(Effect.asVoid);

      const reactorLayer = AgentCompletionReactor.layerWithoutLineage.pipe(
        Layer.provide(
          Layer.mock(AgentLineage)({
            creatorOf: (threadId) => Effect.succeed(creators.get(threadId) ?? null),
          }),
        ),
      );

      /** Runs `body` with a started reactor, then stops it. */
      const withReactor = <A, E, R>(body: (drain: Effect.Effect<void>) => Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const reactor = yield* AgentCompletionReactor.AgentCompletionReactor;
          yield* reactor.start();
          yield* reactor.drain;
          return yield* body(reactor.drain);
        }).pipe(Effect.scoped, Effect.provide(reactorLayer));

      const createThread = (
        threadId: ThreadId,
        title: string,
        options: { readonly createdBy?: ThreadId; readonly pinned?: boolean } = {},
      ) =>
        Effect.gen(function* () {
          yield* dispatch({
            type: "thread.create",
            commandId: CommandId.make(nextId("create")),
            threadId,
            projectId: PROJECT,
            title,
            modelSelection: { instanceId: CODEX, model: "gpt-5-codex" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: yield* now,
            ...(options.createdBy !== undefined ? { createdByThreadId: options.createdBy } : {}),
          });
          if (options.createdBy !== undefined) creators.set(threadId, options.createdBy);
          if (options.pinned === true) {
            yield* dispatch({
              type: "thread.pin",
              commandId: CommandId.make(nextId("pin")),
              threadId,
            });
          }
        });

      const createProject = Effect.gen(function* () {
        yield* dispatch({
          type: "project.create",
          commandId: CommandId.make(nextId("project")),
          projectId: PROJECT,
          title: "Personal",
          workspaceRoot: "/tmp/project-personal",
          createdAt: yield* now,
        });
        yield* createThread(COORDINATOR, "Personal");
        yield* dispatch({
          type: "project.meta.update",
          commandId: CommandId.make(nextId("marker")),
          projectId: PROJECT,
          assistant: { coordinatorThreadId: COORDINATOR },
        });
      });

      const turnStartsOf = (messageId: string) =>
        sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events
      WHERE event_type = 'thread.turn-start-requested'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
    `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

      const phases = managerPhases(sql);
      const manager = ThreadId.make("manager");
      yield* createProject;
      yield* createThread(manager, "Owner", { pinned: true, createdBy: COORDINATOR });
      const requests = new Map<ThreadId, MessageId>();
      for (const name of ["a", "b", "c"]) {
        const target = ThreadId.make(name);
        yield* createThread(target, target, { createdBy: manager });
        const id = yield* phases.approve({
          projectId: PROJECT,
          managerId: manager,
          coordinatorId: COORDINATOR,
          assignmentId: target,
          phaseId: "implement",
          decisionId: "explicit-" + target,
          destinationId: environmentId,
          action: "Implement",
          results: [],
          nextWorkerId: target,
        });
        assert.ok(id);
        assert.strictEqual(
          yield* phases.bind(id, PROJECT, target, "Implement", {
            kind: "agent",
            threadId: manager,
            threadTitle: "Owner",
            replyPath: [manager],
            replyTo: manager,
          }),
          true,
        );

        requests.set(target, id);
      }

      const adopted = new Set<ThreadId>();
      const check = (count: number) =>
        Effect.gen(function* () {
          const claims =
            yield* sql`SELECT target_id, request_id,attempt,decision_id FROM manager_phase_claims ORDER BY target_id`;
          assert.equal(claims.length, count);
          const reservations =
            yield* sql`SELECT thread_id,request_id FROM agent_admission ORDER BY thread_id`;
          assert.deepStrictEqual(
            reservations,
            claims.map((c) => ({ thread_id: c.target_id, request_id: c.request_id })),
          );
          for (const [target, id] of requests) {
            const accepted = claims.some((c) => c.target_id === target);
            if (accepted)
              assert.deepStrictEqual(
                claims.find((c) => c.target_id === target),
                {
                  target_id: target,
                  request_id: id,
                  attempt: 1,
                  decision_id: "explicit-" + target,
                },
              );
            assert.equal(yield* turnStartsOf(id), Number(accepted));
            assert.deepStrictEqual(
              yield* sql`SELECT accepted,adopted_turn_id,adopted_delivery FROM manager_phases WHERE request_id=${id}`,
              [
                {
                  accepted: Number(accepted),
                  adopted_turn_id: adopted.has(target) ? "running-" + target : null,
                  adopted_delivery: adopted.has(target) ? "original" : null,
                },
              ],
            );
          }
          const waiting = yield* phases.waiting(PROJECT);
          assert.deepStrictEqual(
            waiting.map((row) => [row.request_id, row.blocker]),
            [...requests]
              .filter(([target]) => !claims.some((c) => c.target_id === target))
              .map(([, id]) => [id, count === 0 ? MEMORY_SHORTAGE : CPU_SHORTAGE]),
          );
        });
      yield* publish(peak - 1, 2000);
      yield* withReactor(() => check(0));
      // Each fresh reactor first sees the prior decision. At 999 millicores only one
      // 500 millicore request fits. Its reservation remains during the final refill.
      for (const [before, after, cpu] of [
        [0, 1, 999],
        [1, 3, 1500],
      ] as const) {
        yield* withReactor((drain) =>
          Effect.gen(function* () {
            yield* check(before);
            const events = yield* engine.subscribeDomainEvents;
            yield* publish(3 * peak, cpu);
            yield* TestClock.adjust("5 seconds");
            yield* drain;
            yield* check(after);
            const starts = yield* events.pipe(
              Stream.filter((event) => event.type === "thread.turn-start-requested"),
              Stream.take(after - before),
              Stream.runCollect,
            );
            for (const request of starts) {
              if (request.type !== "thread.turn-start-requested") throw new Error("Missing start");
              const target = request.payload.threadId;
              assert.equal(request.payload.messageId, requests.get(target));
              assert.isFalse(adopted.has(target));
              const adoptedAt = yield* now;
              const turnId = TurnId.make("running-" + target);
              const eventId = EventId.make("live-" + target);
              const delivery = livePhaseDelivery(request, {
                type: "turn.started",
                eventId,
                threadId: target,
                turnId,
                provider: ProviderDriverKind.make("codex"),
                providerInstanceId: CODEX,
                createdAt: adoptedAt,
                payload: {},
              });
              assert.ok(delivery);
              const command = {
                type: "thread.session.set",
                commandId: CommandId.make(`provider:${eventId}:thread-session-set:adopt`),
                threadId: target,
                session: {
                  threadId: target,
                  status: "running",
                  providerName: "codex",
                  providerInstanceId: CODEX,
                  runtimeMode: "full-access",
                  activeTurnId: turnId,
                  lastError: null,
                  updatedAt: adoptedAt,
                },
                createdAt: adoptedAt,
              } as const;
              yield* engine.dispatch(command, {
                metadata: { phaseDelivery: delivery },
              });

              adopted.add(target);
              yield* drain;
              yield* check(after);
            }
          }),
        );
      }
      yield* withReactor(() => check(3));
      assert.equal(adopted.size, 3);
    }).pipe(Effect.provide(EngineLayer)),
);
