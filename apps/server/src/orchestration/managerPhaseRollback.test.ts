import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { CommandId, RemoteAgentRecord, ThreadId } from "@cp/contracts";
import * as Client from "@cp/shared/nodeSqliteClient";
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
import linkedAgents from "../persistence/Migrations/087_LinkedAgents.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import * as reader from "../serviceReader.ts";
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
  // This suite tests the restore and writer lock with a compatible previous reader.
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(reader, "trustedServiceReader").mockResolvedValue(true)),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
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
  // The store looks for its tables as soon as it starts.
  yield* linkedAgents.pipe(Effect.provide(Client.layer({ filename: database })));
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* receipts;
    yield* phases;
    yield* createManagerPhaseClaims;
    yield* sql`CREATE TABLE project_move_fences(project_id)`;
    yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,aggregate_kind,stream_id,event_type,command_id,payload_json,metadata_json)`;
    yield* sql`CREATE TABLE projection_thread_messages(message_id)`;
    yield* sql`CREATE TABLE projection_turns(pending_message_id,thread_id,turn_id,state)`;
    yield* sql`CREATE TABLE projection_thread_activities(thread_id,kind,payload_json)`;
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
  const adopt = () =>
    Effect.gen(function* () {
      expect((yield* issue())?.fresh).toBe(true);
      yield* acceptCommand();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_events VALUES
        (2,'thread','worker','thread.turn-start-requested',${commandId},json_object('messageId',${commandId},'threadId','worker'),'{}'),
        (3,'thread','worker','thread.session-set','session',json_object('threadId','worker','session',
         json_object('status','running','activeTurnId','turn','updatedAt',${accepted.acceptedAt})),'{"delivery":"original"}')`;
        yield* sql`INSERT INTO projection_turns VALUES (${commandId},'worker','turn','completed')`;
        yield* sql`UPDATE manager_phases SET attempt=1,attempt_sequence=2,adopted_sequence=3,
        adopted_turn_id='turn',adopted_at=${accepted.acceptedAt},adopted_delivery='original',blocker=NULL`;
      }).pipe(Effect.provide(services()));
    });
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
    adopt,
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

  it.effect("allows exactly matched native adoption with a null non-delivery field", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.adopt();
      expect((yield* f.inspect()).open).toEqual([{ request_id: commandId, attempt: 1 }]);
      yield* f.backup();
      yield* Effect.promise(f.restore);
      expect((yield* f.issue())?.fresh).toBe(false);
      expect((yield* f.inspect()).receipt).toEqual(accepted);
    }),
  );

  it.effect("rejects mismatched adopted claim routes and missing native proof", () =>
    Effect.gen(function* () {
      for (const mutation of [
        "UPDATE manager_phase_claims SET target_id='someone-else'",
        "DELETE FROM orchestration_events WHERE sequence=3",
        "UPDATE manager_phases SET attempt=2",
      ]) {
        const f = yield* fixture;
        yield* f.adopt();
        const db = new NodeSqlite.DatabaseSync(f.database);
        try {
          db.exec(mutation);
        } finally {
          db.close();
        }
        yield* f.backup();
        yield* f.blocked(/unresolved phase claim/);
        expect(yield* f.fs.exists(f.path.join(f.directory, ".restore-pending"))).toBe(false);
      }
    }),
  );

  it.effect("leaves a competing transaction intact when ownership cannot be obtained", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      const writer = new NodeSqlite.DatabaseSync(f.database);
      try {
        writer.exec("BEGIN IMMEDIATE; UPDATE orchestration_command_receipts SET result_sequence=3");
        yield* f.blocked(/locked|exclusive journal/);
        writer.exec("COMMIT");
      } finally {
        writer.close();
      }
      expect((yield* f.inspect()).receipt?.resultSequence).toBe(3);
    }),
  );

  it.effect("excludes an acknowledgment writer at the actual replacement boundary", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      // Intercept the actual Node rename used by the launcher, outside the Effect filesystem.
      const { promises } = yield* Effect.promise(() =>
        vi.importActual<typeof import("node:fs")>("node:fs"),
      );
      const rename = promises.rename;
      let attempted = false;
      const spy = vi.spyOn(promises, "rename").mockImplementation(async (from, to) => {
        if (to === f.database) {
          attempted = true;
          const writer = new NodeSqlite.DatabaseSync(f.database);
          try {
            expect(() =>
              writer.exec("UPDATE orchestration_command_receipts SET result_sequence=3"),
            ).toThrow(/locked/);
          } finally {
            writer.close();
          }
        }
        return rename(from, to);
      });
      try {
        yield* Effect.promise(f.restore);
      } finally {
        spy.mockRestore();
      }
      expect(attempted).toBe(true);
      expect((yield* f.inspect()).receipt).toEqual(accepted);
    }),
  );

  it.effect("preserves a committed acknowledgment between staging and exclusive verification", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.acknowledge();
      yield* f.backup();
      const exec = NodeSqlite.DatabaseSync.prototype.exec;
      let committed = false;
      const spy = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "exec").mockImplementation(function (
        this: NodeSqlite.DatabaseSync,
        sql: string,
      ) {
        if (sql === "BEGIN EXCLUSIVE") {
          const writer = new NodeSqlite.DatabaseSync(f.database);
          try {
            exec.call(writer, "UPDATE orchestration_command_receipts SET result_sequence=3");
            committed = true;
          } finally {
            writer.close();
          }
        }
        return exec.call(this, sql);
      });
      try {
        yield* f.blocked(/retained evidence changed/);
      } finally {
        spy.mockRestore();
      }
      expect(committed).toBe(true);
      expect((yield* f.inspect()).receipt?.resultSequence).toBe(3);
    }),
  );

  it.effect("rejects held and malformed registry entries even in identical pairs", () =>
    Effect.gen(function* () {
      for (const replacement of [
        '"waitId":"wait"',
        '"preservedMoveWaitId":"wait"',
        '"unreachableSince":"held"',
        '"manager":42',
        '"peerReceipts":[null]',
        '"creatorPlacement":{"machineId":"peer"}',
        '"estimate":{"bytes":-1}',
      ]) {
        const f = yield* fixture;
        const raw = yield* f.fs.readFileString(f.registry);
        expect(raw).toContain('"manager":true');
        yield* f.fs.writeFileString(f.registry, raw.replace('"manager":true', replacement));
        yield* f.backup();
        yield* f.blocked(/invalid placement/);
      }
    }),
  );

  it.effect("blocks recovery with an empty marker or no remaining trial snapshot", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.backup();
      yield* f.acceptCommand();
      yield* f.fs.writeFileString(f.path.join(f.directory, ".restore-pending"), "");
      yield* Effect.promise(() =>
        expect(f.recover()).rejects.toThrow(/invalid retained evidence marker/),
      );
      yield* f.fs.remove(f.directory, { recursive: true });
      yield* f.fs.remove(f.directory + ".seal");
      yield* Effect.promise(() =>
        expect(f.recover()).rejects.toThrow(/Missing sealed rollback snapshot/),
      );
      expect((yield* f.inspect()).receipt).toEqual(accepted);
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
