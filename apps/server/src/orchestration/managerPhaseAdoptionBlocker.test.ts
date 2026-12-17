import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { OrchestrationEvent, ProviderRuntimeEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationProjectionPipelineLive } from "./Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionPipeline } from "./Services/ProjectionPipeline.ts";
import { MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import { livePhaseDelivery, type PhaseDelivery } from "./managerPhaseDelivery.ts";
import { encodePhaseValue, recordPhaseEvent } from "./managerPhases.ts";

const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const decodeProvider = Schema.decodeUnknownEffect(ProviderRuntimeEvent);
const layer = OrchestrationProjectionPipelineLive.pipe(
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "phase-blocker-" })),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provideMerge(NodeServices.layer),
);
const at = "2026-12-16T12:00:00.000Z";
const id = MANAGER_PHASE_PREFIX + "verify";
const claim = {
  requestId: id,
  projectId: "project",
  assignmentId: "assignment",
  phaseId: "verify",
  owner: "manager",
  decisionId: "decision",
  destinationId: "office",
  attempt: 1,
};
const manager = { kind: "agent", threadId: "manager", replyTo: "manager", replyPath: ["manager"] };

const waiting = "Awaiting manager start proof";
const modes = [
  "live",
  "other blocker",
  "hold",
  "stop",
  "unknown",
  "wrong turn",
  "stale",
  "replay",
] as const;
const exercise = (mode: (typeof modes)[number]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* OrchestrationEventStore;
    const pipeline = yield* OrchestrationProjectionPipeline;
    let serial = 0;
    const append = (
      type: string,
      threadId: string,
      payload: object,
      commandId: string,
      delivery?: PhaseDelivery,
    ) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const event = yield* decodeEvent({
            type,
            aggregateKind: "thread",
            aggregateId: threadId,
            sequence: ++serial,
            eventId: "e" + serial,
            commandId,
            occurredAt: at,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: { threadId, ...payload },
          });
          const saved = yield* store.append(event);
          yield* pipeline.projectEvent(saved);
          if (type === "thread.session-set" && (mode === "stale" || mode === "replay"))
            yield* sql`UPDATE orchestration_events SET metadata_json=json_object('delivery',${mode}) WHERE sequence=${saved.sequence}`;
          yield* recordPhaseEvent(sql, saved, commandId === id ? claim : undefined, delivery);
          return saved;
        }),
      );
    for (const threadId of ["manager", "worker"])
      yield* append(
        "thread.created",
        threadId,
        {
          projectId: "project",
          createdByThreadId: threadId === "manager" ? "coordinator" : "manager",
          title: threadId,
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          branch: null,
          worktreePath: null,
          createdAt: at,
          updatedAt: at,
        },
        "create" + serial,
      );
    const blocker = mode === "other blocker" ? waiting + " (manual)" : waiting;
    const hold = mode === "hold" ? "paused" : null;
    const stopped = mode === "stop" ? "Stop" : null;
    for (const requestId of [id, "unrelated"])
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json,accepted,blocker)
      VALUES (${requestId},'project','manager','coordinator','assignment',${requestId === id ? "verify" : "other"},'decision','office','verify','[]',${serial},'worker',${yield* encodePhaseValue(manager)},1,${requestId === id ? blocker : waiting})`;
    yield* append(
      "thread.message-sent",
      "worker",
      {
        messageId: id,
        source: manager,
        role: "user",
        text: "test",
        streaming: false,
        turnId: null,
        createdAt: at,
        updatedAt: at,
      },
      id,
    );
    const request = yield* append(
      "thread.turn-start-requested",
      "worker",
      { messageId: id, createdAt: at },
      id,
    );
    if (request.type !== "thread.turn-start-requested") throw new Error("request missing");
    yield* sql`UPDATE manager_phases SET hold=${hold}, stopped=${stopped} WHERE request_id=${id}`;
    const provider = yield* decodeProvider({
      type: "turn.started",
      threadId: "worker",
      eventId: "native",
      provider: "codex",
      turnId: mode === "wrong turn" ? "other" : "turn",
      createdAt: at,
      payload: {},
    });
    if (provider.type !== "turn.started") throw new Error("start missing");
    const live = mode === "unknown" ? undefined : livePhaseDelivery(request, provider);
    const start = yield* append(
      "thread.session-set",
      "worker",
      {
        session: {
          threadId: "worker",
          status: "running",
          activeTurnId: "turn",
          providerName: "codex",
          lastError: null,
          updatedAt: at,
        },
      },
      "provider:native:thread-session-set:uuid",
      live,
    );
    const verified = mode === "live" || mode === "other blocker";
    assert.deepEqual(
      yield* sql`SELECT blocker,hold,stopped,adopted_delivery FROM manager_phases WHERE request_id=${id}`,
      [
        {
          blocker: mode === "live" ? null : blocker,
          hold,
          stopped,
          adopted_delivery: verified ? "original" : null,
        },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT blocker,adopted_at FROM manager_phases WHERE request_id='unrelated'`,
      [{ blocker: waiting, adopted_at: null }],
    );
    if (mode === "live") {
      yield* sql`UPDATE manager_phases SET blocker=${waiting} WHERE request_id=${id}`;
      yield* recordPhaseEvent(sql, start, undefined, live);
      yield* recordPhaseEvent(sql, { ...start });
      assert.deepEqual(yield* sql`SELECT blocker FROM manager_phases WHERE request_id=${id}`, [
        { blocker: waiting },
      ]);
    }
  }).pipe(Effect.provide(layer));

for (const mode of modes)
  it.effect("updates the adoption blocker only on verified start: " + mode, () => exercise(mode));
