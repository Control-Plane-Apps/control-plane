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
import { agentPushId, MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import { livePhaseDelivery, type PhaseDelivery } from "./managerPhaseDelivery.ts";
import { encodePhaseValue, recordPhaseEvent } from "./managerPhases.ts";

const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const decodeProvider = Schema.decodeUnknownEffect(ProviderRuntimeEvent);
const layer = OrchestrationProjectionPipelineLive.pipe(
  Layer.provideMerge(OrchestrationEventStoreLive),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "phase-delivery-" })),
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

const modes = [
  "live",
  "manager adoption",
  "wrong coordinator",
  "history",
  "import",
  "recreated",
  "delayed",
  "wrong turn",
  "duplicate",
  "replayed request",
  "wrong owner",
  "missing model requirement",
  "wrong project",
  "ambiguous",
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
            metadata:
              mode === "import" && type === "thread.session-set" && threadId === "first"
                ? { historyImport: true }
                : {},
            payload: { threadId, ...payload },
          });
          const saved = yield* store.append(event);
          yield* pipeline.projectEvent(saved);
          yield* recordPhaseEvent(sql, saved, commandId === id ? claim : undefined, delivery);
          return saved;
        }),
      );
    const create = (threadId: string) =>
      append(
        "thread.created",
        threadId,
        {
          projectId: mode === "wrong project" && threadId === "second" ? "elsewhere" : "project",
          createdByThreadId:
            threadId === "manager" || (threadId === "second" && mode === "wrong owner")
              ? "coordinator"
              : "manager",
          title: threadId,
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          branch: null,
          worktreePath: null,
          createdAt: at,
          updatedAt: at,
        },
        "create" + serial,
      );
    const message = (
      threadId: string,
      messageId: string,
      source: object,
      delivery?: PhaseDelivery,
    ) =>
      append(
        "thread.message-sent",
        threadId,
        {
          messageId,
          source,
          role: "user",
          text: "test",
          streaming: false,
          turnId: null,
          createdAt: at,
          updatedAt: at,
        },
        messageId,
        delivery,
      );
    for (const worker of ["manager", "first", "second"]) yield* create(worker);
    yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json)
 VALUES (${id},'project','manager','coordinator','assignment','verify','decision','office','verify','[]',${serial},'second',${yield* encodePhaseValue(manager)})`;
    const request = (worker: string, messageId: string) =>
      Effect.gen(function* () {
        yield* message(worker, messageId, manager);
        const event = yield* append(
          "thread.turn-start-requested",
          worker,
          { messageId, createdAt: at },
          messageId,
        );
        if (event.type !== "thread.turn-start-requested") throw new Error("request missing");
        return event;
      });
    const lifecycle = (
      req: Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>,
      running: boolean,
    ) =>
      Effect.gen(function* () {
        const threadId = req.payload.threadId;
        const provider = yield* decodeProvider({
          type: running ? "turn.started" : "turn.completed",
          threadId,
          eventId: "provider" + serial,
          provider: "codex",
          turnId: !running && mode === "wrong turn" ? "other" : threadId + "-turn",
          createdAt: at,
          payload: running ? {} : { state: "completed" },
        });
        if (provider.type !== "turn.started" && provider.type !== "turn.completed")
          throw new Error("provider event missing");
        const live = livePhaseDelivery(req, provider);
        assert.isUndefined(livePhaseDelivery(req, provider));
        return yield* append(
          "thread.session-set",
          threadId,
          {
            session: {
              threadId,
              status: running ? "running" : "ready",
              activeTurnId: running ? provider.turnId : null,
              providerName: "codex",
              lastError: null,
              updatedAt: at,
            },
          },
          `provider:${provider.eventId}:thread-session-set:uuid`,
          live,
        );
      });
    if (mode === "manager adoption" || mode === "wrong coordinator") {
      const source = {
        kind: "agent",
        threadId: "coordinator",
        replyTo: "coordinator",
        replyPath: ["coordinator"],
      };
      yield* sql`UPDATE manager_phases SET next_worker_id=NULL,accepted=1,receipt_state='queued',
        source_json=${yield* encodePhaseValue(source)} WHERE request_id=${id}`;
      yield* message("manager", id, mode === "wrong coordinator" ? manager : source);
      const requestEvent = yield* append(
        "thread.turn-start-requested",
        "manager",
        { messageId: id, createdAt: at },
        id,
      );
      if (requestEvent.type !== "thread.turn-start-requested") throw new Error("request missing");
      yield* lifecycle(requestEvent, true);
      assert.deepEqual(
        yield* sql`SELECT receipt_state,adopted_delivery FROM manager_phases WHERE request_id=${id}`,
        [
          mode === "manager adoption"
            ? { receipt_state: "delivered", adopted_delivery: "original" }
            : { receipt_state: "queued", adopted_delivery: null },
        ],
      );
      return;
    }
    if (mode === "ambiguous")
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json)
 VALUES ('other','project','manager','coordinator','assignment','other','decision','office','verify','[]',${serial},'second',${yield* encodePhaseValue(manager)})`;
    const first = yield* request("first", "work");
    yield* lifecycle(first, true);
    const terminal = yield* lifecycle(first, false);
    if (terminal.type !== "thread.session-set") throw new Error("terminal missing");
    if (mode === "recreated") yield* create("first");
    if (mode === "delayed") yield* request("first", "later");
    const push = agentPushId("first", "work");
    const result = yield* message(
      "manager",
      push,
      { kind: "agent", threadId: "first" },
      mode === "history" ? { ...terminal } : terminal,
    );
    yield* recordPhaseEvent(sql, result, undefined, terminal);
    yield* sql`UPDATE manager_phases SET accepted=1`;
    if (mode === "missing model requirement")
      yield* sql`UPDATE manager_phases SET scope_json='{"version":1,"requestedModel":"required"}'`;
    const second = yield* request("second", id);
    const adopted = yield* lifecycle(mode === "replayed request" ? { ...second } : second, true);
    if (mode === "duplicate") yield* lifecycle(second, true);
    const ok = [
      "live",
      "duplicate",
      "missing model requirement",
      "wrong owner",
      "wrong project",
      "replayed request",
    ].includes(mode);
    const started = ![
      "missing model requirement",
      "wrong owner",
      "wrong project",
      "replayed request",
    ].includes(mode);
    assert.deepEqual(
      yield* sql`SELECT trigger_delivery,adopted_delivery FROM manager_phases WHERE request_id=${id}`,
      [{ trigger_delivery: ok ? "original" : null, adopted_delivery: started ? "original" : null }],
    );
    assert.deepEqual(
      yield* sql`SELECT sequence FROM orchestration_events WHERE json_extract(metadata_json,'$.delivery')='original' ORDER BY sequence`,
      [
        ...(ok ? [{ sequence: result.sequence }] : []),
        ...(started ? [{ sequence: adopted.sequence }] : []),
      ],
    );
  }).pipe(Effect.provide(layer));

for (const mode of modes)
  it.effect("classifies native phase events with " + mode + " transport", () => exercise(mode));
