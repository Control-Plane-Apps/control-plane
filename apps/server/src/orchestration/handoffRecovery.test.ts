import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type ProjectStatus } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { agentCreateIds } from "./agentProtocol.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  alreadyNotified,
  currentHandoffs,
  handoffStatus,
  readHandoffs,
  recoveryWake,
  withLinkedOwner,
  type Handoff,
} from "./handoffRecovery.ts";

const since = "2026-12-21T10:00:00.000Z";
const now = Date.parse(since);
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
  version: 2,
  revision: 2,
  state: "delivered",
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
const status: ProjectStatus = {
  id: "build",
  agents: [manager],
  title: "Build",
  summary: "Review",
  state: "working",
  kind: "in-progress",
  updatedAt: since,
};

it("keeps delivery separate from consent, activity and verification on the board", () => {
  const readable = { ...status, detail: "Testing the updated build." };
  for (const state of [
    "queued",
    "delivered",
    "accepted",
    "working",
    "blocked",
    "verified",
  ] as const) {
    const result = handoffStatus(readable, [
      { ...row, state, evidence: "internal", reason: state === "blocked" ? "Rejected" : null },
    ]);
    expect(result.detail).toBe(readable.detail);
  }
  const child = { ...row, target: ThreadId.make("child"), assignment: "other", running: true };
  expect(
    handoffStatus({ ...readable, id: "aggregate", kind: "queued" }, [
      { ...row, completed: 1 },
      child,
    ]).kind,
  ).toBe("in-progress");
  const decision = { ...status, kind: "decide" as const, state: "needs-you" as const };
  expect(handoffStatus(decision, [row])).toBe(decision);
  const unrelated = { ...status, id: "other" };
  expect(handoffStatus(unrelated, [{ ...row, state: "verified", held: 1 }])).toBe(unrelated);
  expect(handoffStatus(unrelated, [row, { ...row, assignment: "second" }])).toBe(unrelated);
});

it("reuses the stall receipt after restart and invalidates it on progress or changed scope", () => {
  expect(recoveryWake(row, now + 59999, 1)).toBeUndefined();
  const at = now + 60000;
  const original = recoveryWake(row, at, 1);
  expect(original).toBeDefined();
  expect(recoveryWake({ ...row }, at + 50000, 1)).toEqual(original);
  expect(recoveryWake({ ...row, reason: "New reason" }, at, 1)?.id).toBe(original?.id);
  expect(recoveryWake({ ...row, version: 3 }, at, 1)?.id).not.toBe(original?.id);
  expect(recoveryWake({ ...row, revision: 3 }, at, 1)?.id).not.toBe(original?.id);
  expect(recoveryWake({ ...row, since: "2026-12-21T10:01:00.000Z" }, at, 1)).toBeUndefined();
  expect(recoveryWake(row, at, 0)).toBeUndefined();
  const lost = withLinkedOwner({ ...row, machine: "office" }, []);
  expect(recoveryWake(lost, now, 0)?.text).toContain("Linked owner unavailable");
  expect(recoveryWake({ ...lost, held: 1 }, at, 1)).toBeUndefined();
  expect(recoveryWake({ ...lost, state: "verified" }, at, 1)).toBeUndefined();
});

it.effect(
  "reconciles settlement and rejection against durable phase evidence, holds and late results",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,assistant_json)
      VALUES ('project','Project','/project','[]',${since},${since},'{"coordinatorThreadId":"coordinator"}')`;
      for (const id of ["coordinator", "manager"]) {
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,model_selection_json,runtime_mode,interaction_mode,created_at,updated_at,pinned_at)
        VALUES (${id},'project',${id},'{"provider":"codex","model":"gpt-5"}','full-access','default',${since},${since},${since})`;
      }
      const first = agentCreateIds("coordinator", "ordinary").messageId;
      const record = makeRecord({
        homeProjectId: project,
        creatorThreadId: "coordinator",
        firstMessageId: first,
        assignment: { requestId: first, action: "Review", since, outcome: "failed" },
        failedStartRequestId: first,
        firstMessageAccepted: true,
        inFlight: null,
        state: "open",
      });
      const [failed] = yield* currentHandoffs(sql, [record], project);
      expect(failed?.reason).toBe("Provider failed to start");
      if (!failed) return expect.fail("missing home request");
      const failedWake = recoveryWake(failed, now, 0);
      const legacy = failedWake!.id.slice(0, -3) + encodeURIComponent(',"delivered","Old reason"]');
      yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
        VALUES (${legacy},'thread','coordinator',${since},1,'accepted')`;
      expect(yield* alreadyNotified(sql, failedWake!.id)).toBe(true);
      expect(
        yield* alreadyNotified(
          sql,
          recoveryWake({ ...failed, revision: failed.revision + 1 }, now, 0)!.id,
        ),
      ).toBe(false);
      expect(failedWake?.text).toContain("Provider failed to start");
      expect(recoveryWake(failed, now + 60000, 0)).toEqual(failedWake);
      const phase = { ...failed, request: "phase" };
      expect(withLinkedOwner({ ...phase, reason: null }, [record]).reason).toBeNull();
      expect(
        withLinkedOwner({ ...phase, reason: null }, [
          { ...record, failedStartRequestId: agentCreateIds("coordinator", "phase").messageId },
        ]).reason,
      ).toBe("Provider failed to start");
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence)
      VALUES ('request','project','manager','coordinator','build','review','decision','local','Review','[]',0)`;
      expect(yield* readHandoffs(sql)).toHaveLength(0);
      yield* sql`UPDATE manager_phases SET receipt_state='queued'`;
      const wake = Effect.gen(function* () {
        const [current] = yield* readHandoffs(sql);
        return current && recoveryWake(current, now, 0);
      });
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET blocker='Waiting for approved dependencies'`;
      expect(handoffStatus(status, yield* readHandoffs(sql)).detail).toBeUndefined();
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET blocker='Missing linked receipt. Reconcile before retry'`;
      expect((yield* wake)?.text).toContain("Delivery requires reconciliation");
      yield* sql`UPDATE manager_phases SET blocker=NULL`;
      yield* sql`UPDATE projection_threads SET settled_at=${since} WHERE thread_id='manager'`;
      const settled = yield* wake;
      expect(settled).toBeUndefined();
      expect(yield* wake).toEqual(settled);
      yield* sql`INSERT INTO project_move_fences(project_id,move_id) VALUES ('project','move')`;
      expect(yield* wake).toBeUndefined();
      yield* sql`DELETE FROM project_move_fences`;
      expect(yield* wake).toEqual(settled);
      yield* sql`UPDATE projection_threads SET settled_at=NULL`;
      yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES ('request','thread','manager',${since},1,'rejected')`;
      expect((yield* wake)?.text).toContain("Delivery rejected");
      yield* sql`UPDATE manager_phases SET hold='approval pending'`;
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET hold=NULL,stopped='Stop'`;
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET stopped=NULL`;
      yield* sql`INSERT INTO manager_phases(request_id,project_id,manager_id,coordinator_id,assignment_id,phase_id,decision_id,destination_id,action,results_json,approved_sequence,scope_version)
        VALUES ('new-request','project','manager','coordinator','build','new-scope','new-decision','local','Review','[]',1,2)`;
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET receipt_state='delivered' WHERE request_id='request'`;
      expect(yield* wake).toBeUndefined();
    }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistenceMemory, NodeServices.layer))),
);

it("keeps exact workstream holds and blockers ahead of sibling activity", () => {
  const sibling = { ...row, target: ThreadId.make("sibling"), assignment: "other", running: true };
  const exact = { ...row, target: ThreadId.make("child") };
  for (const blocker of [
    { ...exact, held: 1 },
    { ...exact, state: "blocked" as const, reason: "Needs input" },
  ]) {
    expect(handoffStatus(status, [sibling, blocker]).kind).toBe("waiting");
    expect(
      handoffStatus({ ...status, id: "aggregate", kind: "queued" }, [blocker, sibling]).kind,
    ).toBe("in-progress");
    expect(
      handoffStatus({ ...status, id: "aggregate", kind: "waiting", waitingOn: "Approval" }, [
        blocker,
        sibling,
      ]).kind,
    ).toBe("waiting");
    expect(handoffStatus(status, [{ ...sibling, assignment: status.id }, blocker]).kind).toBe(
      "waiting",
    );
  }
  expect(handoffStatus(status, [sibling, exact]).kind).toBe("queued");
  expect(handoffStatus({ ...status, id: "aggregate", kind: "queued" }, [exact, sibling]).kind).toBe(
    "in-progress",
  );
});

it("shows a running child on the aggregate while keeping its manager's own assignment blocked", () => {
  const parent = {
    ...row,
    manager: row.coordinator,
    state: "blocked" as const,
    reason: "Waiting for review",
    completed: 1,
  };
  const child = { ...row, target: ThreadId.make("child"), assignment: "tests", running: true };
  const aggregate: ProjectStatus = {
    ...status,
    id: "aggregate",
    kind: "queued",
    detail: "Checking the build.",
  };
  const hold: ProjectStatus = {
    ...aggregate,
    kind: "waiting",
    signal: "hold",
    waitingOn: "Approval",
  };
  for (const rows of [
    [parent, child],
    [child, parent],
  ]) {
    expect(handoffStatus(status, rows)).toMatchObject({
      kind: "waiting",
      waitingOn: parent.reason,
    });
    expect(handoffStatus(aggregate, rows)).toMatchObject({
      kind: "in-progress",
      detail: aggregate.detail,
    });
    expect(handoffStatus(hold, rows)).toBe(hold);
  }
  expect(handoffStatus(aggregate, [{ ...parent, held: 1 }, child]).kind).toBe("waiting");
  expect(handoffStatus(aggregate, [parent, { ...child, held: 1 }]).kind).toBe("waiting");
  expect(handoffStatus(aggregate, [parent, { ...child, running: false, completed: 1 }]).kind).toBe(
    "waiting",
  );
});
