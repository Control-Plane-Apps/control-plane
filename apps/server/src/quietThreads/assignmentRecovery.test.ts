import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { currentHandoffs, type Handoff } from "../orchestration/handoffRecovery.ts";
import {
  canReconcile,
  dueAssignments,
  interruptedCandidate,
  reconcileAssignments,
} from "./assignmentRecovery.ts";

const since = "2026-12-21T10:00:00.000Z";
const start = Date.parse(since);
const project = ProjectId.make("project");
const manager = ThreadId.make("manager");
const row: Handoff = {
  project,
  manager,
  coordinator: ThreadId.make("coordinator"),
  target: manager,
  request: "request",
  assignment: "build",
  phase: "review",
  version: 1,
  revision: 1,
  state: "queued",
  since,
  reason: null,
  held: 0,
  completed: 0,
  machine: null,
  peerProject: null,
  created: null,
  evidence: null,
  queueBlocker: null,
};

it("times each adopted request independently and ignores another turn on the same owner", () => {
  const later = "2026-12-21T10:04:59.000Z";
  const requests = [row, { ...row, request: "other" }];
  const runs = [
    {
      threadId: manager,
      requestId: "other",
      projectId: project,
      title: "Manager",
      session: "running",
      lastError: null,
      pendingInput: 0,
      turnState: "running",
      turnAt: since,
      plan: [{ step: "Build", status: "inProgress" }],
      planAt: later,
      updatedAt: later,
    },
  ];
  expect(dueAssignments(requests, runs, start + 299_999)).toEqual([]);
  expect(dueAssignments(requests, runs, start + 300_000)).toEqual([{ row, since: start }]);
  expect(dueAssignments(requests, runs, start + 599_000)).toHaveLength(2);
  expect(dueAssignments([{ ...row, revision: 2, since: later }], [], start + 300_000)).toEqual([]);
});

it("leaves unresolved, linked and already-running work with the owner", () => {
  for (const patch of [
    { held: 1 },
    { machine: "linked" },
    { reason: "Delivery requires reconciliation" },
    { state: "working" },
    { state: "blocked" },
    { state: "verified" },
  ] as const)
    expect(canReconcile({ ...row, ...patch }, [])).toBeFalsy();
  expect(
    canReconcile(row, [
      {
        id: row.assignment,
        title: "Build",
        summary: "Awaiting approval",
        state: "needs-you",
        kind: "decide",
        updatedAt: since,
      },
    ]),
  ).toBeFalsy();
});

it.effect(
  "wakes the existing queue only for a current bound receipt and never replays its action",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
      VALUES ('project','Project','/project','[]',${since},${since},'{"coordinatorThreadId":"coordinator"}')`;
      for (const id of ["coordinator", "manager"]) {
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,runtime_mode,interaction_mode,created_at,updated_at,pinned_at)
        VALUES (${id},'project',${id},'{"provider":"codex","model":"gpt-5"}','full-access','default',${since},${since},${since})`;
      }
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,source_json)
      VALUES ('request','project','manager','coordinator','build','review','decision','local','Review','[]',0,'{"kind":"agent","threadId":"coordinator","threadTitle":"Coordinator","replyTo":"coordinator"}')`;
      yield* sql`UPDATE manager_phases SET receipt_state='queued'`;
      yield* sql`UPDATE manager_phase_receipts SET recorded_at=${since}`;
      const due = dueAssignments(yield* currentHandoffs(sql, [], project), [], start + 300_000);
      const calls: ProjectId[] = [];
      const wake = reconcileAssignments(sql, project, due, [], (id) =>
        Effect.sync(() => {
          calls.push(id);
        }),
      );
      yield* wake;
      expect(calls).toEqual([project]);
      yield* sql`UPDATE manager_phases SET hold='Approval pending'`;
      yield* wake;
      yield* sql`UPDATE manager_phases SET hold=NULL,stopped='Stop'`;
      yield* wake;
      yield* sql`UPDATE manager_phases SET stopped=NULL,linked_sent=1`;
      yield* wake;
      yield* sql`UPDATE manager_phases SET linked_sent=0,receipt_state='delivered'`;
      yield* wake;
      expect(calls).toEqual([project]);
      expect(yield* sql`SELECT * FROM projection_thread_messages`).toHaveLength(0);
    }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistenceMemory, NodeServices.layer))),
);

it("requires an accepted interrupted request on the original local owner before proposing a claim", () => {
  const request = { ...row, state: "working" as const, reason: "Owner turn failed" };
  const run = {
    coordinator: row.coordinator,
    threadId: manager,
    requestId: row.request,
    projectId: project,
    title: "Manager",
    session: "ready",
    lastError: null,
    pendingInput: 0,
    turnState: "interrupted",
    turnId: TurnId.make("interrupted-turn"),
    turnAt: since,
    plan: null,
    planAt: null,
    updatedAt: since,
  };
  expect(interruptedCandidate(request, [run], [], [])).toBe(run.turnId);
  expect(interruptedCandidate(request, [run], [], undefined)).toBeUndefined();
  for (const patch of [
    { machine: "linked" },
    { state: "delivered" },
    { held: 1 },
    { completed: 1 },
  ] as const) {
    expect(interruptedCandidate({ ...request, ...patch }, [run], [], [])).toBeUndefined();
  }
  for (const patch of [
    { requestId: "new" },
    { coordinator: ThreadId.make("other") },
    { turnId: null },
    { session: "running" },
    { session: "stopped" },
    { lastError: "Provider failed" },
    { pendingInput: 1 },
    { turnState: "completed" },
  ]) {
    expect(interruptedCandidate(request, [{ ...run, ...patch }], [], [])).toBeUndefined();
  }
});
