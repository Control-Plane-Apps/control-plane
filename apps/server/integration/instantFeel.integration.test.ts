// @effect-diagnostics nodeBuiltinImport:off - reads and removes temporary fixture files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { RemoteAgentRecord } from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { currentHandoffs, recoveryWake } from "../src/orchestration/handoffRecovery.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../src/orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../src/orchestration/ThreadPlanProgress.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import { instantFeelFixture, rowsWithoutAssignments } from "./InstantFeelFixture.integration.ts";
import { readProfile } from "./instantFeel/profile.ts";
import {
  cpuWork,
  describeLoad,
  describeStalls,
  judge,
  latency,
  latencyByType,
  readSpans,
  spread,
} from "./instantFeel/report.ts";

const sample = (ms: number, type = "rpc", error: string | null = null) => ({
  type,
  isClient: true,
  ms,
  error,
});

it("reports nearest-rank percentiles whatever the order of the answers", () => {
  const samples = Array.from({ length: 100 }, (_, index) => sample(100 - index));
  expect(latency(samples)).toEqual({ count: 100, failed: 0, p50: 50, p95: 95, p99: 99, max: 100 });
  expect(spread([3, 1, 2])).toEqual({ min: 1, median: 2, max: 3 });
});

it("fails a slow kind of request that many fast ones would hide", () => {
  const samples = [
    ...Array.from({ length: 500 }, () => sample(2)),
    ...Array.from({ length: 5 }, () => sample(400, "shell")),
  ];
  expect(judge(latencyByType(samples), []).requests).toEqual({ pass: false, slow: ["shell"] });
});

it("fails a kind of request that did not always get its answer, and a run without any", () => {
  const samples = [sample(2), sample(3, "rpc", "503")];
  expect(judge(latencyByType(samples), []).requests).toEqual({ pass: false, slow: ["rpc"] });
  expect(judge({}, []).requests.pass).toBe(false);
});

it("lists stalls of the measured time with the work that ran wholly inside them", () => {
  const span = (name: string, startMs: number, durationMs: number, sql?: string) =>
    JSON.stringify({
      name,
      startTimeUnixNano: String(startMs * 1e6),
      durationMs,
      attributes: sql === undefined ? {} : { "db.query.text": sql },
    });
  const stalls = describeStalls({
    ticks: [
      { lateMs: 900, cpuMs: 800, endUs: 0, endMs: 900 },
      { lateMs: 400, cpuMs: 380, endUs: 0, endMs: 2_500 },
      { lateMs: 200, cpuMs: 190, endUs: 0, endMs: 3_000 },
    ],
    startMs: 1_000,
    endMs: 5_000,
    spans: readSpans([
      span("sql.execute", 2_150, 120, "SELECT\n  1"),
      span("sql.execute", 2_300, 80, "SELECT 1"),
      span("http.server GET", 1_500, 1_500),
      "",
    ]),
    profile: null,
  });
  expect(stalls).toEqual([
    {
      ms: 400,
      cpuMs: 380,
      atSeconds: 1.1,
      spans: [{ name: "sql.execute: SELECT 1", count: 2, ms: 200 }],
      cpu: [],
    },
  ]);
  expect(judge(latencyByType([sample(1)]), stalls).stalls).toEqual({
    pass: false,
    count: 1,
    longestMs: 400,
  });
});

it("measures the load of the measured time only, and the receipt lookup of old and new servers", () => {
  const usage = [0, 1_000, 2_000, 3_000].map((atMs, second) => ({
    atMs,
    activeMs: [0, 900, 1_500, 2_100][second]!,
    idleMs: [0, 100, 500, 900][second]!,
    cpuMs: second * 800,
    peakRssMb: 100 + second,
  }));
  const lookup = (startMs: number, ms: number) => ({
    name: "sql.execute",
    startMs,
    endMs: startMs + ms,
    sql: "SELECT q.key AS lookup,json_extract(a.payload_json,'$.scopeVersion') AS version, …[truncated]",
  });
  expect(
    describeLoad({
      usage,
      registrySaves: [500, 1_500, 2_500],
      spans: [lookup(100, 900), lookup(1_200, 70), lookup(1_400, 90)],
      startMs: 1_000,
      endMs: 3_000,
    }),
  ).toEqual({
    mainThreadBusyPercent: 60,
    corePercent: 80,
    peakRssMb: 103,
    registrySavesPerMinute: 60,
    receiptLookup: { count: 2, meanMs: 80 },
  });
});

it("finds the Status rows a server returned without reading their assignments", () => {
  const assignmentRows = ["a", "b", "c"].map((projectId) => ({ projectId, rowId: "row" }));
  const project = (id: string, kind: string) => ({
    id,
    assistant: { statuses: [{ id: "row", kind }] },
  });
  expect(
    rowsWithoutAssignments({ assignmentRows }, [project("a", "waiting"), project("b", "queued")]),
  ).toEqual(assignmentRows.slice(1));
});

it("gives CPU time to the work that was running, within the asked part of a profile", () => {
  const frame = (functionName: string) => ({
    functionName,
    url: "node:fs",
    lineNumber: 0,
    columnNumber: 0,
  });
  const profile = readProfile({
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 3] },
      { id: 2, callFrame: frame("readFileSync") },
      { id: 3, callFrame: frame("writeFileSync") },
    ],
    startTime: 1_000,
    samples: [2, 2, 3, 3, 2],
    timeDeltas: [0, 100, 100, 300, 500],
  });
  expect(cpuWork(profile, 1_000, 1_500)).toEqual([
    { work: "writeFileSync", percent: 60 },
    { work: "readFileSync", percent: 40 },
  ]);
});

const decodeRegistry = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ agents: Schema.Array(RemoteAgentRecord) })),
);

it.live(
  "gives the server's own reads managers, assignments and Status boards to work through",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cp-instant-feel-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const { database, registry, manifest } = yield* instantFeelFixture(directory, "small", 1);
      const { agents } = decodeRegistry(NodeFS.readFileSync(registry, "utf8"));
      const { shell, rows } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* ProjectionSnapshotQuery;
        return {
          shell: yield* snapshots.getShellSnapshot(),
          rows: yield* currentHandoffs(sql, agents, undefined, true),
        };
      }).pipe(
        Effect.provide(
          OrchestrationProjectionSnapshotQueryLive.pipe(
            Layer.provide(ThreadBackgroundLiveness.layer),
            Layer.provide(ThreadPlanProgress.layer),
            Layer.provide(RepositoryIdentityResolver.layer),
            Layer.provideMerge(makeSqlitePersistenceLive(database)),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );

      const boards = shell.projects.flatMap((project) => project.assistant?.statuses ?? []);
      expect(boards).toHaveLength(manifest.counts.statusRows!);
      expect(manifest.counts.statusRows).toBe(3 * 30);
      // These rows are stored as queued. Only a read that ran the assignment query says otherwise.
      expect(manifest.assignmentRows.length).toBeGreaterThan(0);
      expect(rowsWithoutAssignments(manifest, shell.projects)).toEqual([]);
      const linked = new Set<string>(agents.map((agent) => agent.threadId));
      const named = new Set<string>(boards.flatMap((row) => row.agents ?? []));
      expect([...named].some((id) => linked.has(id))).toBe(true);
      expect([...named].some((id) => !linked.has(id))).toBe(true);
      const local = rows.filter((row) => !linked.has(row.target) && row.phase === "Assignment");
      expect(local.filter((row) => row.manager !== row.coordinator).length).toBeGreaterThan(10);
      // Every assignment found its receipts: none is left at the state a missing one would give.
      expect(new Set(rows.map((row) => row.state))).toEqual(new Set(["working", "verified"]));
      const ofLinked = rows.filter((row) => linked.has(row.target));
      expect(ofLinked.filter((row) => row.phase === "Assignment")).toHaveLength(agents.length);
      expect(ofLinked.some((row) => row.phase !== "Assignment")).toBe(true);
      expect(rows.filter((row) => row.phase !== "Assignment")).toHaveLength(
        manifest.counts.handoffs!,
      );
      // A fresh server must not open with a burst of reminders the real machine would not send.
      expect(rows.flatMap((row) => recoveryWake(row, manifest.nowMs, 15) ?? [])).toEqual([]);
    }).pipe(Effect.scoped),
);
