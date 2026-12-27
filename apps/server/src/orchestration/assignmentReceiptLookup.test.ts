import { ProjectId, ThreadId, type RemoteAgentRecord } from "@cp/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { AGENT_FIRST_MESSAGE_PREFIX, agentPushId } from "./agentProtocol.ts";
import { assignmentEvidence } from "./assignmentReceipts.ts";

const NOW = "2026-12-01T12:00:00.000Z";
const PROJECT = ProjectId.make("project");
const HOME = ThreadId.make("coordinator");

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
    VALUES(${PROJECT},'Project','/tmp/project','[]',${NOW},${NOW},${`{"coordinatorThreadId":"${HOME}"}`})`;
  for (const [thread, project] of [
    [HOME, PROJECT],
    ["manager", PROJECT],
    ["elsewhere", "other-project"],
  ] as const)
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
      VALUES(${thread},${project},${thread},${NOW},${NOW})`;
  return sql;
});

const worker = (
  target: string,
  request: string,
  version = 1,
  overrides: Partial<RemoteAgentRecord> = {},
) =>
  makeRecord({
    threadId: target,
    homeProjectId: PROJECT,
    creatorThreadId: HOME,
    firstMessageId: AGENT_FIRST_MESSAGE_PREFIX + target,
    firstMessageAccepted: true,
    assignment: { requestId: request, version, action: "Review", since: NOW },
    ...overrides,
  });

interface Receipt {
  readonly target: string;
  readonly request: string;
  readonly revision: number;
  readonly state?: string;
  readonly version?: number;
  readonly journal?: string;
  readonly manager?: string;
  /** What the payload says, when it differs from the manager in the ID. Null leaves it out. */
  readonly owner?: string | null;
  readonly assignment?: string;
  /** IDs before scope versions were recorded ended after the revision. */
  readonly legacyId?: boolean;
}

const receipt = (sql: SqlClient.SqlClient, input: Receipt) => {
  const manager = input.manager ?? HOME;
  const version = input.version ?? 1;
  const owner = input.owner === undefined ? manager : input.owner;
  const id =
    "cp-assignment-receipt:" +
    JSON.stringify([
      manager,
      input.target,
      input.request,
      ...(input.legacyId ? [] : [version]),
      input.revision,
    ]);
  const payload = JSON.stringify({
    requestId: input.request,
    scopeVersion: version,
    revision: input.revision,
    state: input.state ?? "working",
    evidence: `${input.state ?? "working"} ${input.revision}`,
    target: input.target,
    assignmentId: input.assignment ?? AGENT_FIRST_MESSAGE_PREFIX + input.target,
    ...(owner === null ? {} : { managerId: owner }),
  });
  return sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
    VALUES(${id},${input.journal ?? manager},'info','agent.assignment.receipt','Receipt',${payload},${`2026-12-01T13:00:0${input.revision}.000Z`})`;
};

const evidence = (sql: SqlClient.SqlClient, records: readonly RemoteAgentRecord[]) =>
  assignmentEvidence(sql, PROJECT, HOME, records, true).pipe(
    Effect.map((rows) =>
      rows.map((row) => [
        row.targetId,
        row.receiptState,
        row.revision,
        row.evidence,
        row.consent,
        row.since,
      ]),
    ),
  );

/** The SQL text of every statement `effect` runs. */
const statementsOf = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const statements = new Set<string>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const attribute = span.attribute.bind(span);
      span.attribute = (key, value) => {
        if (key === "db.query.text" && typeof value === "string") statements.add(value);
        attribute(key, value);
      };
      return span;
    },
  });
  return effect.pipe(Effect.withTracer(tracer), Effect.as(statements));
};

it.effect("reads only the receipts of the requests it reports", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    yield* receipt(sql, { target: "worker", request: "request", revision: 0, state: "accepted" });
    // SQLite fails on this payload, so the lookup may not touch another request's receipt.
    yield* sql`INSERT INTO projection_thread_activities(activity_id,thread_id,tone,kind,summary,payload_json,created_at)
      VALUES(${`cp-assignment-receipt:["${HOME}","worker","finished",1,0]`},${HOME},'info','agent.assignment.receipt','Receipt','not json',${NOW})`;
    assert.deepStrictEqual(yield* evidence(sql, [worker("worker", "request")]), [
      ["worker", "accepted", 1, "accepted 0", true, "2026-12-01T13:00:00.000Z"],
    ]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("finds receipts by primary key instead of walking the journal", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const lookups = [...(yield* statementsOf(evidence(sql, [worker("worker", "request")])))].filter(
      (text) => text.includes("agent.assignment.receipt"),
    );
    assert.lengthOf(lookups, 1);
    const plan = yield* sql.unsafe<{ detail: string }>(
      "EXPLAIN QUERY PLAN " + lookups[0],
      lookups[0]!
        .split("?")
        .slice(1)
        .map(() => "[]"),
    );
    const activities = plan.map((row) => row.detail).filter((detail) => /\ba\b/.test(detail));
    assert.deepStrictEqual(activities, [
      "SEARCH a USING INDEX sqlite_autoindex_projection_thread_activities_1 (activity_id>? AND activity_id<?)",
    ]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("keeps revision order, scope, owner and journal rules", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    // Written out of order, and past nine, where text order and number order differ.
    for (const [revision, state] of [
      [10, "blocked"],
      [2, "working"],
      [9, "working"],
      [0, "accepted"],
    ] as const)
      yield* receipt(sql, { target: "ordered", request: "one", revision, state });
    // Another request whose ID starts the same way.
    yield* receipt(sql, { target: "ordered", request: "one-more", revision: 11 });
    // A first request reported before owners and scope versions were recorded.
    yield* receipt(sql, {
      target: "legacy",
      request: "old",
      revision: 1,
      state: "accepted",
      owner: null,
      legacyId: true,
    });
    // Without an owner, only version 1 counts.
    yield* receipt(sql, {
      target: "unowned",
      request: "two",
      revision: 0,
      version: 2,
      owner: null,
    });
    // Receipts of the previous scope, another owner, another assignment.
    yield* receipt(sql, { target: "rescoped", request: "scope", revision: 3, state: "accepted" });
    yield* receipt(sql, { target: "reowned", request: "owner", revision: 0, owner: "manager" });
    yield* receipt(sql, { target: "other", request: "work", revision: 0, assignment: "another" });
    // A placed manager's worker reports in the coordinator's journal, not the manager's.
    const placed = { creatorThreadId: "manager", creatorPlacement: {} as never };
    yield* receipt(sql, {
      target: "placed",
      request: "p",
      revision: 0,
      manager: "manager",
      journal: HOME,
    });
    yield* receipt(sql, { target: "misfiled", request: "p", revision: 0, manager: "manager" });
    // A journal thread that now belongs to another Project.
    yield* receipt(sql, { target: "moved", request: "m", revision: 0, manager: "elsewhere" });
    // IDs are matched exactly, whatever characters they hold.
    yield* receipt(sql, { target: 'quote"\\é%_*', request: 'r"[1],é', revision: 0 });

    const none = (target: string) => [target, "delivered", 0, null, false, NOW];
    const at = (revision: number) => `2026-12-01T13:00:0${revision}.000Z`;
    const delivered = (record: RemoteAgentRecord): RemoteAgentRecord => ({
      ...record,
      assignment: { ...record.assignment!, outcome: "completed" },
    });
    assert.deepStrictEqual(
      yield* evidence(
        sql,
        [
          worker("ordered", "one"),
          worker("legacy", "old"),
          worker("unowned", "two", 2),
          worker("rescoped", "scope", 2),
          worker("reowned", "owner"),
          worker("other", "work"),
          worker("placed", "p", 1, placed),
          worker("misfiled", "p", 1, placed),
          worker("moved", "m", 1, { creatorThreadId: "elsewhere" }),
          worker('quote"\\é%_*', 'r"[1],é'),
        ].map(delivered),
      ),
      [
        ["ordered", "blocked", 11, "blocked 10", true, at(10)],
        ["legacy", "accepted", 2, "accepted 1", true, at(1)],
        none("unowned"),
        none("rescoped"),
        none("reowned"),
        none("other"),
        ["placed", "working", 1, "working 0", false, at(0)],
        none("misfiled"),
        none("moved"),
        ['quote"\\é%_*', "working", 1, "working 0", false, at(0)],
      ],
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("finds a linked agent's latest result among that agent's own messages", () =>
  Effect.gen(function* () {
    const sql = yield* setup;
    const linked = (target: string) =>
      makeRecord({
        threadId: target,
        homeProjectId: PROJECT,
        creatorThreadId: HOME,
        firstMessageId: AGENT_FIRST_MESSAGE_PREFIX + target,
        firstMessageAccepted: true,
      });
    const result = (target: string, request: string, overrides: Record<string, unknown> = {}) => {
      const { machineId, peerProjectId, createdAt } = linked(target);
      const source = {
        kind: "agent",
        threadId: target,
        linkedResult: {
          machineId,
          projectId: peerProjectId,
          peerCreatedAt: createdAt,
          requestId: request,
          recipient: HOME,
          ...overrides,
        },
      };
      return sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at,source_json)
        VALUES(${agentPushId(target, request)},${HOME},'user','done',0,${NOW},${NOW},${JSON.stringify(source)})`;
    };
    const send = (target: string, id: string) => `cp-remote-send:${target}:${id}`;
    yield* result("a", send("a", "2"));
    yield* result("a", send("a", "1"));
    // Newer, but for another machine, and for an agent whose ID starts the same way.
    yield* result("a", send("a", "3"), { machineId: "elsewhere" });
    yield* result("a:b", send("a:b", "4"));
    const read = assignmentEvidence(sql, PROJECT, HOME, [linked("a"), linked("a:b"), linked("c")]);
    assert.deepStrictEqual(
      (yield* read).map((row) => [row.targetId, row.requestId, row.receiptState]),
      [
        ["a", send("a", "1"), "delivered"],
        ["a:b", send("a:b", "4"), "delivered"],
        ["c", AGENT_FIRST_MESSAGE_PREFIX + "c", "delivered"],
      ],
    );
    const lookup = [...(yield* statementsOf(read))].find((text) =>
      text.trimStart().startsWith("SELECT json_extract(source_json,'$.linkedResult.requestId')"),
    );
    // Any other index here means reading the whole conversation once per agent.
    const plan = yield* sql.unsafe<{ detail: string }>(
      "EXPLAIN QUERY PLAN " + lookup,
      lookup!
        .split("?")
        .slice(1)
        .map(() => "x"),
    );
    assert.deepStrictEqual(
      plan.map((row) => row.detail).filter((detail) => /^(SEARCH|SCAN)/.test(detail)),
      [
        "SEARCH projection_thread_messages USING INDEX sqlite_autoindex_projection_thread_messages_1 (message_id>? AND message_id<?)",
      ],
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
