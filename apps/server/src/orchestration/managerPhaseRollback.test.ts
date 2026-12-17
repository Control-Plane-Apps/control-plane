import * as NodeSqlite from "node:sqlite";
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
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import receipts from "../persistence/Migrations/002_OrchestrationCommandReceipts.ts";
import phases from "../persistence/Migrations/067_ManagerPhases.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { Launcher, backupDatabaseOnce, restoreDatabaseBackup } from "../serviceLauncher.ts";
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
  const writeRegistry = (
    resultReceipts: string[],
    queuedSends: RemoteAgentRecord["queuedSends"] = [],
  ) =>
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
            queuedSends,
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

  const pending = {
    id: "test",
    fromVersion: "0.0.121",
    targetVersion: "0.0.122",
    dbPath: database,
    status: "pending",
  } as const;
  const directory = path.join(base, "runtime", "db-backup", pending.id);
  const backup = () => Effect.promise(() => backupDatabaseOnce(base, pending));
  const restore = () => restoreDatabaseBackup(base, pending);
  const blocked = (reason: RegExp) =>
    Effect.promise(() => expect(restore()).rejects.toThrow(reason));
  const issue = () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => issuePhaseClaim(sql, route)).pipe(
      Effect.provide(services()),
    );
  const acceptCommand = (resultSequence: number = accepted.resultSequence) =>
    Effect.flatMap(OrchestrationCommandReceiptRepository, (repo) =>
      repo.upsert({ ...accepted, resultSequence }),
    ).pipe(Effect.provide(services()));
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
  const acknowledge = () => acceptCommand().pipe(Effect.andThen(writeRegistry(["result-2"])));
  return {
    fs,
    path,
    registry,
    recover: () =>
      new Launcher(base, {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: pending.fromVersion,
        update: pending,
      }).run(),
    database,
    directory,
    backup,
    restore,
    blocked,
    issue,
    acknowledge,
    acceptCommand,
    writeRegistry,
    inspect,
  };
});

it.layer(NodeServices.layer)("manager phase rollback", (it) => {
  it.effect(
    "refuses a stale pair and both directions of acknowledgment skew before replacement",
    () =>
      Effect.gen(function* () {
        for (const side of ["database", "registry", "both"]) {
          const f = yield* fixture;
          yield* f.backup();
          if (side !== "registry") yield* f.acceptCommand();
          if (side !== "database") yield* f.writeRegistry(["result-2"]);
          const retained = yield* f.inspect();
          yield* f.blocked(side === "database" ? /dispatch evidence changed/ : /registry changed/);
          expect(yield* f.inspect()).toEqual(retained);
          expect(yield* f.fs.exists(f.path.join(f.directory, ".restore-pending"))).toBe(true);
          yield* f.blocked(/rollback blocked/);
          if (side !== "registry") expect(yield* f.issue()).toBeNull();
        }
      }),
  );

  it.effect("never rewinds an outstanding ordinal even if a later receipt exists", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.backup();
      const first = yield* f.issue();
      expect(first?.fresh).toBe(true);
      yield* f.acceptCommand();
      yield* f.blocked(/unresolved phase claim/);
      expect(yield* f.issue()).toEqual({ ...first, fresh: false });
      expect((yield* f.inspect()).receipt).toEqual(accepted);
    }),
  );

  it.effect("rejects a changed snapshot, missing seal and missing independent registry", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      const stored = f.path.join(f.directory, "remote-agents.json");
      const original = yield* f.fs.readFile(stored);
      yield* f.fs.writeFileString(stored, '{"version":1,"agents":[]}');
      yield* f.blocked(/snapshot pair changed/);
      yield* f.fs.writeFile(stored, original);
      yield* f.fs.remove(f.registry);
      yield* f.blocked(/registry changed/);
      yield* f.fs.writeFile(f.registry, original);
      yield* f.fs.remove(f.directory + ".seal");
      yield* f.blocked(/ENOENT/);
      expect((yield* f.inspect()).receipt).toEqual(accepted);
    }),
  );

  it.effect("blocks recovery even when a retry sees the old pair again", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      yield* f.acceptCommand(3);
      yield* f.blocked(/dispatch evidence changed/);
      yield* Effect.promise(() => expect(f.recover()).rejects.toThrow(/dispatch evidence changed/));
      expect((yield* f.inspect()).receipt?.resultSequence).toBe(3);
      yield* f.acceptCommand(2);
      yield* f.blocked(/retained evidence changed/);
      expect(yield* f.issue()).toBeNull();
    }),
  );

  it.effect("does not infer acceptance from an absent trial database or a damaged snapshot", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      yield* f.fs.writeFileString(f.path.join(f.directory, "database"), "invalid");
      yield* f.blocked(/snapshot pair changed/);
      expect((yield* f.inspect()).receipt).toEqual(accepted);
      const missing = yield* fixture;
      yield* missing.backup();
      yield* missing.fs.remove(missing.database);
      yield* missing.blocked(/unable to open database file/);
      expect(yield* missing.fs.exists(missing.database)).toBe(false);
    }),
  );

  it.effect("includes uncheckpointed receipts when checking a stopped trial", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.backup();
      const writer = new NodeSqlite.DatabaseSync(f.database);
      try {
        writer.exec(
          "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN; SELECT count(*) FROM orchestration_command_receipts",
        );
        yield* f.acceptCommand();
        expect(yield* f.fs.exists(f.database + "-wal")).toBe(true);
        expect(
          writer.prepare("SELECT 1 FROM orchestration_command_receipts").get(),
        ).toBeUndefined();
        yield* f.blocked(/dispatch evidence changed/);
        expect((yield* f.inspect()).receipt).toEqual(accepted);
      } finally {
        writer.close();
      }
    }),
  );

  it.effect("blocks a queued send even when the registry matches the backup", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.writeRegistry(
        [],
        [
          {
            messageId: "cp-remote:queued",
            text: "work",
            replyTo: "manager",
            queuedAt: accepted.acceptedAt,
          },
        ],
      );
      yield* f.backup();
      yield* f.blocked(/unresolved or invalid placement/);
    }),
  );

  it.effect("restores reconciled evidence and denies a repeat claim across restart", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      const retained = yield* f.inspect();
      yield* f.backup();
      yield* Effect.promise(f.restore);
      expect(yield* f.inspect()).toEqual(retained);
      expect(yield* f.issue()).toBeNull();
      yield* Effect.promise(f.restore);
      expect(yield* f.issue()).toBeNull();
    }),
  );
});
