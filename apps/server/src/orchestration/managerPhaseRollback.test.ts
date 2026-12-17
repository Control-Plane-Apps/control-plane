import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, RemoteAgentRecord, ThreadId } from "@t3tools/contracts";
import * as Client from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import * as ServerConfig from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import receipts from "../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import phases from "../persistence/Migrations/067_ManagerPhases.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { MANAGER_PHASE_PREFIX } from "./agentProtocol.ts";
import { issuePhaseClaim } from "./managerPhaseClaim.ts";
import { createManagerPhaseClaims } from "./managerPhaseClaimSchema.ts";

const route = {
  requestId: MANAGER_PHASE_PREFIX + '["p","a","phase"]',
  projectId: "p",
  decisionId: "decision",
  destinationId: "office",
  targetId: "worker",
};
const commandId = CommandId.make(route.requestId);
const accepted = {
  commandId,
  aggregateKind: "thread",
  aggregateId: ThreadId.make("worker"),
  acceptedAt: "2026-12-16T00:00:00.000Z",
  resultSequence: 2,
  status: "accepted",
  error: null,
} as const;
const encode = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      agents: Schema.Array(RemoteAgentRecord),
    }),
  ),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped();
  const config = ServerConfig.layerTest(process.cwd(), base);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
  yield* fs.makeDirectory(stateDir, { recursive: true });
  const registry = path.join(stateDir, "remote-agents.json");
  const database = path.join(stateDir, "state.sqlite");
  const services = () =>
    Layer.merge(
      RemoteAgentStoreLive.pipe(Layer.provide(config)),
      OrchestrationCommandReceiptRepositoryLive,
    ).pipe(Layer.provideMerge(Client.layer({ filename: database })));
  const writeRegistry = (resultReceipts: string[]) =>
    fs.writeFileString(
      registry,
      encode({
        version: 1,
        agents: [
          {
            threadId: "manager",
            machineId: "office",
            machineLabel: "Office",
            peerProjectId: "peer",
            homeProjectId: "p",
            title: "Manager",
            creatorThreadId: "coord",
            runtimeMode: "auto",
            createdAt: accepted.acceptedAt,
            state: "open",
            endedAt: null,
            inFlight: null,
            queuedSends: [],
            lastPhase: "idle",
            lastActivityAt: null,
            manager: true,
            resultReceipts,
          },
        ],
      }),
    );
  yield* writeRegistry([]);
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* receipts;
    yield* phases;
    yield* createManagerPhaseClaims;
    yield* sql`CREATE TABLE project_move_fences(project_id)`;
    yield* sql`CREATE TABLE orchestration_events(sequence,aggregate_kind,stream_id,event_type,command_id)`;
    yield* sql`CREATE TABLE projection_thread_messages(message_id)`;
    yield* sql`CREATE TABLE projection_turns(pending_message_id)`;
    yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,
      decision_id,destination_id,action,results_json,approved_sequence,next_worker_id,source_json)
      VALUES (${commandId},'p','manager','coord','a','phase','decision','office','work','[]',1,'worker','{}')`;
  }).pipe(Effect.provide(services()));

  // Each operation closes its SQLite connection before copying either file.
  const snapshot = Effect.gen(function* () {
    return { db: yield* fs.readFile(database), json: yield* fs.readFile(registry) };
  });
  const restore = (pair: { db: Uint8Array; json: Uint8Array }) =>
    fs.writeFile(database, pair.db).pipe(Effect.andThen(fs.writeFile(registry, pair.json)));
  const issue = () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => issuePhaseClaim(sql, route)).pipe(
      Effect.provide(services()),
    );
  const acknowledge = () =>
    Effect.flatMap(OrchestrationCommandReceiptRepository, (repo) => repo.upsert(accepted)).pipe(
      Effect.provide(services()),
      Effect.andThen(writeRegistry(["result-2"])),
    );
  const inspect = () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const repo = yield* OrchestrationCommandReceiptRepository;
      const store = yield* RemoteAgentStore;
      const manager = Option.getOrThrow(yield* store.get("manager"));
      const open =
        yield* sql`SELECT request_id,attempt FROM manager_phase_claims WHERE not_delivered IS NULL`;
      return {
        receipt: Option.getOrNull(yield* repo.getByCommandId({ commandId })),
        results: manager.resultReceipts,
        open,
      };
    }).pipe(Effect.provide(services()));
  return { snapshot, restore, issue, acknowledge, inspect };
});

// Test-only comparison against independently retained evidence for this one request.
// A restored pair cannot establish its own freshness.
type Fixture = Effect.Success<typeof fixture>;
type Evidence = Effect.Success<ReturnType<Fixture["inspect"]>>;
const reconcile = (state: Evidence, retained: Evidence) => {
  if (state.open.length || retained.open.length) return "unresolved claim";
  if (!retained.results?.length || !retained.results.every((id) => state.results?.includes(id)))
    return "missing result";
  if (!state.receipt || retained.receipt?.status !== "accepted") return "missing acceptance";
  expect(state.receipt).toEqual(retained.receipt);
  return "already accepted";
};

it.layer(NodeServices.layer)("manager phase rollback", (it) => {
  it.effect(
    "detects a missing acknowledgment on either side and preserves reconciled evidence",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const before = yield* f.snapshot;
        yield* f.acknowledge();
        const after = yield* f.snapshot;
        const retained = yield* f.inspect();
        expect(retained.receipt).toEqual(accepted);
        expect(retained.results).toEqual(["result-2"]);
        const scratch = yield* fixture;
        const guardedRestore = (pair: typeof after) =>
          Effect.gen(function* () {
            yield* scratch.restore(pair);
            const verdict = reconcile(yield* scratch.inspect(), retained);
            if (verdict === "already accepted") yield* f.restore(pair);
            return verdict;
          });
        expect(yield* guardedRestore({ ...after, db: before.db })).toBe("missing acceptance");
        expect(yield* f.inspect()).toEqual(retained);
        expect(yield* guardedRestore({ ...after, json: before.json })).toBe("missing result");
        expect(yield* f.inspect()).toEqual(retained);
        expect(yield* guardedRestore(before)).toBe("missing result");
        expect(yield* f.inspect()).toEqual(retained);
        expect(yield* guardedRestore(after)).toBe("already accepted");
        expect(yield* f.issue()).toBeNull();
        expect(reconcile(yield* f.inspect(), retained)).toBe("already accepted");
      }),
  );

  it.effect(
    "keeps an open claim unresolved and exposes the risk of restoring both stale files",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const before = yield* f.snapshot;
        const first = yield* f.issue();
        expect(first?.fresh).toBe(true);
        const pending = yield* f.snapshot;
        yield* f.acknowledge();
        const retained = yield* f.inspect();
        expect(retained.receipt).toEqual(accepted);
        expect(retained.results).toEqual(["result-2"]);
        const scratch = yield* fixture;
        yield* scratch.restore(pending);
        expect(reconcile(yield* scratch.inspect(), retained)).toBe("unresolved claim");
        expect(yield* scratch.issue()).toEqual({ ...first, fresh: false });
        yield* scratch.restore(before);
        expect(yield* scratch.inspect()).toEqual({ receipt: null, results: [], open: [] });
        expect(reconcile(yield* scratch.inspect(), retained)).toBe("unresolved claim");
        // Negative control only. Bypassing the comparison can reissue the same ordinal.
        expect(yield* scratch.issue()).toEqual(first);
        expect(yield* f.inspect()).toEqual(retained);
      }),
  );
});
