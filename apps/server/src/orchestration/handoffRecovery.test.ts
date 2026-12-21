import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type ProjectStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeRecord } from "../agentMachines/testFixtures.ts";
import { agentCreateIds } from "./agentProtocol.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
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
  for (const [state, kind, detail] of [
    ["queued", "queued", "Queued"],
    ["delivered", "queued", "Delivered, awaiting explicit acceptance"],
    ["accepted", "queued", "Explicitly accepted"],
    ["working", "in-progress", "Working"],
    ["blocked", "waiting", "Blocked"],
    ["verified", "queued", "Verified"],
  ] as const) {
    const result = handoffStatus(status, [
      { ...row, state, reason: state === "blocked" ? "Rejected" : null },
    ]);
    expect(result.kind).toBe(kind);
    expect(result.detail).toContain(detail);
    expect(result.detail).toContain("scope v2");
  }
  expect(handoffStatus(status, [{ ...row, state: "working", completed: 1 }]).detail).toContain(
    "awaiting verification",
  );
  const decision = { ...status, kind: "decide" as const, state: "needs-you" as const };
  expect(handoffStatus(decision, [row])).toBe(decision);
  const unrelated = { ...status, id: "other" };
  expect(handoffStatus(unrelated, [{ ...row, state: "verified", held: 1 }]).detail).toContain(
    "Verified",
  );
  expect(handoffStatus(unrelated, [row, { ...row, assignment: "second" }])).toBe(unrelated);
});

it("reuses the stall receipt after restart and invalidates it on progress or changed scope", () => {
  expect(recoveryWake(row, now + 59999, 1)).toBeUndefined();
  const at = now + 60000;
  const original = recoveryWake(row, at, 1);
  expect(original).toBeDefined();
  expect(recoveryWake({ ...row }, at + 50000, 1)).toEqual(original);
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
      expect(handoffStatus(status, yield* readHandoffs(sql)).detail).toContain(
        "Waiting for approved dependencies",
      );
      expect(yield* wake).toBeUndefined();
      yield* sql`UPDATE manager_phases SET blocker='Missing linked receipt. Reconcile before retry'`;
      expect((yield* wake)?.text).toContain("Delivery requires reconciliation");
      yield* sql`UPDATE manager_phases SET blocker=NULL`;
      yield* sql`UPDATE projection_threads SET settled_at=${since} WHERE thread_id='manager'`;
      const settled = yield* wake;
      expect(settled?.text).toContain("settled before verification");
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
