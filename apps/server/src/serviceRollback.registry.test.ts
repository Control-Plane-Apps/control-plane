import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it, vi } from "@effect/vitest";
import { RemoteAgentRecord } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { backupDatabaseOnce, restoreDatabaseBackup } from "./serviceLauncher.ts";
import * as ServiceReader from "./serviceReader.ts";

const createdAt = "2026-12-16T00:00:00.000Z";
const manager: RemoteAgentRecord = {
  threadId: "manager",
  machineId: "host",
  machineLabel: "Host",
  peerProjectId: "peer",
  homeProjectId: "project",
  title: "Manager",
  creatorThreadId: "coordinator",
  runtimeMode: "auto",
  createdAt,
  manager: true,
  state: "settled",
  endedAt: createdAt,
  inFlight: null,
  queuedSends: [],
  lastPhase: "completed",
  lastActivityAt: createdAt,
};
const evidence = {
  resultReceipts: ["push"],
  resultPlacements: {
    push: {
      threadId: "worker",
      machineId: "remote",
      peerProjectId: "other",
      createdAt,
      peerCreatedAt: createdAt,
    },
  },
  archiveConfirmed: true,
} as const;
const registry = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), agents: Schema.Array(RemoteAgentRecord) }),
);
const encode = Schema.encodeSync(registry);
const decode = Schema.decodeUnknownSync(registry);

const encodeAgent = Schema.encodeSync(Schema.fromJsonString(RemoteAgentRecord));
type Linked = readonly [
  agents: readonly RemoteAgentRecord[],
  store: Readonly<Record<string, string | number | null>>,
];

const fixture = (
  fromVersion: string,
  record: RemoteAgentRecord,
  change: {
    readonly before?: (db: NodeSqlite.DatabaseSync) => void;
    readonly trial?: (db: NodeSqlite.DatabaseSync, raw: string) => void;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped();
    const file = path.join(base, "remote-agents.json");
    const dbPath = path.join(base, "state.sqlite");
    const pending = {
      id: "trial",
      status: "pending",
      dbPath,
      fromVersion,
      targetVersion: "0.0.123",
    } as const;
    const other = { ...manager, threadId: "other", homeProjectId: "unrelated" };
    const raw = encode({ version: 1, agents: [record, other] });
    yield* fs.writeFileString(file, raw);
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(
        "CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error)",
      );
      change.before?.(db);
    } finally {
      db.close();
    }
    yield* Effect.promise(() => backupDatabaseOnce(base, pending));
    const trial = new NodeSqlite.DatabaseSync(dbPath);
    try {
      trial.exec("PRAGMA user_version=122");
      change.trial?.(trial, raw);
    } finally {
      trial.close();
    }
    const version = () => {
      const current = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        return current.prepare("PRAGMA user_version").get()?.user_version;
      } finally {
        current.close();
      }
    };
    return {
      base,
      fs,
      file,
      raw,
      version,
      retryTrial: () => backupDatabaseOnce(base, pending),
      restore: () => restoreDatabaseBackup(base, pending),
    };
  });

it.layer(NodeServices.layer)("registry rollback", (it) => {
  for (const fromVersion of ["0.0.121", "9.9.9"]) {
    for (const field of ["resultReceipts", "resultPlacements", "archiveConfirmed"] as const) {
      for (const state of ["open", "settled"] as const) {
        it.effect(
          `blocks ${fromVersion} before it can rewrite ${field} on the ${state} record`,
          () =>
            Effect.gen(function* () {
              const test = yield* fixture(fromVersion, {
                ...manager,
                state,
                endedAt: state === "open" ? null : createdAt,
                [field]: evidence[field],
              });
              yield* Effect.promise(() =>
                expect(test.retryTrial()).rejects.toThrow(/unverified .*reader/),
              );
              yield* Effect.promise(() =>
                expect(test.restore()).rejects.toThrow(/unverified .*reader/),
              );
              assert.strictEqual(test.version(), 122);
              assert.strictEqual(yield* test.fs.readFileString(test.file), test.raw);
            }),
        );
      }
    }
  }

  const waiting = {
    messageId: "cp-remote-send:manager:result:one",
    text: "Finished",
    replyTo: "manager",
    queuedAt: createdAt,
    sender: { id: "worker", title: "Worker" },
  } as const;
  for (const [name, send, refusal] of [
    ["allows a waiting worker result", waiting, null],
    [
      "needs a verified reader for a result on its way to the coordinator",
      { ...waiting, handover: "stopped" },
      /unverified .*reader/,
    ],
    [
      "blocks a result that may have reached the manager",
      { ...waiting, baselineTurnId: null },
      /unresolved/,
    ],
    [
      "blocks a queued request",
      { ...waiting, messageId: "cp-remote-send:manager:request" },
      /unresolved/,
    ],
  ] as const)
    it.effect(name, () =>
      Effect.gen(function* () {
        const test = yield* fixture("0.0.121", {
          ...manager,
          state: "open",
          endedAt: null,
          queuedSends: [send],
        });
        yield* Effect.promise(() =>
          refusal
            ? expect(test.restore()).rejects.toThrow(refusal)
            : expect(test.restore()).resolves.toBeUndefined(),
        );
        assert.strictEqual(yield* test.fs.readFileString(test.file), test.raw);
      }),
    );

  // The store is switched on by hand here: a launcher cannot use the server's own code either.
  const linkedAgents = (
    db: NodeSqlite.DatabaseSync,
    agents: readonly RemoteAgentRecord[],
    store: Readonly<Record<string, string | number | null>>,
  ) => {
    db.exec(`CREATE TABLE IF NOT EXISTS linked_agents(thread_id,position,removed_at,record);
      CREATE TABLE IF NOT EXISTS linked_agent_results(thread_id,result_id,position,assignment,placement);
      CREATE TABLE IF NOT EXISTS linked_agent_store(id,active,revision,copy_revision,copy_kind,copy_hash,
        imported_hash,unreadable);
      DELETE FROM linked_agents; DELETE FROM linked_agent_store;`);
    for (const [position, agent] of agents.entries())
      db.prepare("INSERT INTO linked_agents VALUES (?,?,NULL,?)").run(
        agent.threadId,
        position,
        encodeAgent(agent),
      );
    db.prepare("INSERT INTO linked_agent_store VALUES (1,1,?,?,?,?,?,?)").run(
      store.revision ?? 1,
      store.copy_revision ?? 1,
      store.copy_kind ?? "complete",
      store.copy_hash ?? null,
      store.imported_hash ?? null,
      store.unreadable ?? "[]",
    );
  };
  const other = { ...manager, threadId: "other", homeProjectId: "unrelated" };
  const changed = { ...other, title: "Changed" };
  const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
  for (const [name, before, trial, refusal] of [
    [
      "allows going back from a trial that only imported the file",
      null,
      (raw: string) => [[manager, other], { copy_hash: sha(raw), imported_hash: sha(raw) }],
      null,
    ],
    [
      "blocks when the trial imported another file",
      null,
      () => [[manager, other], { copy_hash: sha("x"), imported_hash: sha("x") }],
      /evidence changed/,
    ],
    [
      "blocks when the trial changed an agent after the import",
      null,
      (raw: string) => [
        [manager, changed],
        { revision: 2, copy_hash: sha(raw), imported_hash: sha(raw) },
      ],
      /evidence changed/,
    ],
    [
      "allows going back when both versions used the database and nothing changed",
      [[manager, changed], { revision: 9, copy_revision: 9 }],
      () => [[manager, changed], { revision: 9, copy_revision: 9 }],
      null,
    ],
    [
      "blocks when both used the database and an agent changed",
      [[manager, other], { revision: 9, copy_revision: 9 }],
      () => [[manager, changed], { revision: 10, copy_revision: 9 }],
      /evidence changed/,
    ],
    [
      "reads a request in the database that the file does not show",
      [
        [{ ...manager, state: "open", endedAt: null, waitId: "wait" }, other],
        { revision: 9, copy_revision: 8 },
      ],
      () => [
        [{ ...manager, state: "open", endedAt: null, waitId: "wait" }, other],
        { revision: 9, copy_revision: 8 },
      ],
      /unresolved/,
    ],
    [
      "blocks while the database holds agents nobody could read",
      null,
      () => [[manager, other], { revision: 2, unreadable: '["{}"]' }],
      /unreadable/,
    ],
  ] as readonly (readonly [string, Linked | null, (raw: string) => Linked, RegExp | null])[])
    it.effect(name, () =>
      Effect.gen(function* () {
        const test = yield* fixture("0.0.121", manager, {
          before: (db) => before && linkedAgents(db, ...before),
          trial: (db, raw) => linkedAgents(db, ...trial(raw)),
        });
        yield* Effect.promise(() =>
          refusal
            ? expect(test.restore()).rejects.toThrow(refusal)
            : expect(test.restore()).resolves.toBeUndefined(),
        );
        assert.strictEqual(yield* test.fs.readFileString(test.file), test.raw);
      }),
    );

  it.effect("allows a legacy reader when the registry has no protected fields", () =>
    Effect.gen(function* () {
      const test = yield* fixture("0.0.121", manager);
      yield* Effect.promise(test.restore);
      assert.strictEqual(test.version(), 0);
      assert.strictEqual(yield* test.fs.readFileString(test.file), test.raw);
    }),
  );

  it.effect("preserves settled evidence through restore and an unrelated registry rewrite", () =>
    Effect.gen(function* () {
      const record = { ...manager, ...evidence };
      const test = yield* fixture("0.0.122", record);
      // Stand in only for bundled executable identity. Exercise the real sealed restore.
      const reader = vi
        .spyOn(ServiceReader, "trustedServiceReader")
        .mockImplementation(async (base, version) => base === test.base && version === "0.0.122");
      try {
        yield* Effect.promise(() =>
          expect(test.retryTrial()).rejects.toThrow(/unverified .*reader/),
        );
        yield* Effect.promise(test.restore);
      } finally {
        reader.mockRestore();
      }
      assert.strictEqual(test.version(), 0);
      const saved = decode(yield* test.fs.readFileString(test.file));
      const agents = saved.agents.map((agent) =>
        agent.threadId === "other" ? { ...agent, title: "Updated" } : agent,
      );
      yield* test.fs.writeFileString(test.file, encode({ ...saved, agents }));
      const rewritten = decode(yield* test.fs.readFileString(test.file));
      assert.strictEqual(rewritten.agents[1]?.title, "Updated");
      assert.deepStrictEqual(rewritten.agents[0], record);
    }),
  );
});
