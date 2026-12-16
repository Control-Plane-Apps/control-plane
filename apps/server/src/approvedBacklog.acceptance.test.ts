// @effect-diagnostics nodeBuiltinImport:off - synthetic SQLite fixtures.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test, type TestContext } from "vite-plus/test";

import { openBacklog } from "./approvedBacklog.ts";

const projectId = "fixture-project";
const owner = "fixture-owner";
const ready = { projectId, owner, available: true, hold: null };
const controller = { projectId, assignmentId: "office-1", phaseId: "controller-test" };
const agent = { ...controller, phaseId: "agent-check" };
const unrelated = { ...agent, assignmentId: "independent" };
type Id = typeof controller;
type Backlog = ReturnType<typeof openBacklog>;

function fixture(t: TestContext) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "approved-backlog-"));
  const path = NodePath.join(dir, "synthetic.sqlite");
  let db = openBacklog(path);
  t.onTestFinished(() => {
    try {
      db.close();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    db,
    restart() {
      db.close();
      db = openBacklog(path);
      return db;
    },
  };
}

function add(db: Backlog, id: Id, dependencies: Id[] = []) {
  db.add({ ...id, owner, action: "Verify fixture", stopCondition: "Fixture failed", dependencies });
}

function expectClaim(db: Backlog, id: Id) {
  const row = db.claim(ready);
  NodeAssert.ok(row, `Expected ${id.assignmentId}/${id.phaseId}`);
  NodeAssert.equal(row.projectId, id.projectId);
  NodeAssert.equal(row.assignmentId, id.assignmentId);
  NodeAssert.equal(row.phaseId, id.phaseId);
  NodeAssert.equal(row.owner, owner);
  NodeAssert.equal(row.status, "claimed");
  return row;
}

function office(db: Backlog) {
  add(db, controller);
  add(db, agent, [controller]);
  db.approve(controller, "allow-controller");
}

test("Office-1 controller success unlocks the approved agent check exactly once", (t) => {
  const { db, restart } = fixture(t);
  office(db);
  db.approve(agent, "allow-agent");
  const controllerClaim = expectClaim(db, controller);
  db.receipt(controllerClaim, owner, "started", "controller running");
  NodeAssert.equal(db.claim(ready), null);
  db.receipt(controllerClaim, owner, "completed", "controller passed");
  db.receipt(controllerClaim, owner, "completed", "controller passed");

  const recovered = restart();
  const agentClaim = expectClaim(recovered, agent);
  NodeAssert.equal(recovered.claim(ready), null);
  recovered.receipt(agentClaim, owner, "started", "agent running");
  recovered.receipt(agentClaim, owner, "completed", "agent passed");
  const finished = restart();
  NodeAssert.equal(finished.list().length, 2);
  NodeAssert.equal(finished.claim(ready), null);
});

test("controller approval never authorizes the next phase or blocks unrelated work", (t) => {
  const { db, restart } = fixture(t);
  office(db);
  const controllerClaim = expectClaim(db, controller);
  db.receipt(controllerClaim, owner, "started", "controller running");
  db.receipt(controllerClaim, owner, "completed", "controller passed");
  const recovered = restart();
  NodeAssert.equal(recovered.claim(ready), null);
  add(recovered, unrelated);
  recovered.approve(unrelated, "allow-independent");
  const unrelatedClaim = expectClaim(recovered, unrelated);
  recovered.receipt(unrelatedClaim, owner, "started", "independent running");
  recovered.receipt(unrelatedClaim, owner, "completed", "independent passed");
  NodeAssert.equal(recovered.claim(ready), null);
  recovered.approve(agent, "allow-agent");
  expectClaim(recovered, agent);
});

for (const sent of [false, true]) {
  test(`restart after ${sent ? "send" : "claim"} requires reconciliation before retry`, (t) => {
    const { db, restart } = fixture(t);
    office(db);
    db.approve(agent, "allow-agent");
    const controllerClaim = expectClaim(db, controller);
    if (sent) db.receipt(controllerClaim, owner, "sent", "message queued");
    const recovered = restart();
    NodeAssert.equal(recovered.claim(ready), null);
    recovered.receipt(controllerClaim, owner, "not-delivered", "confirmed absent");
    NodeAssert.equal(recovered.claim({ ...ready, available: false }), null);
    NodeAssert.equal(recovered.claim({ ...ready, hold: "release active" }), null);
    const retry = expectClaim(recovered, controller);
    NodeAssert.notEqual(retry.attempt, controllerClaim.attempt);
    NodeAssert.throws(() => recovered.receipt(controllerClaim, owner, "started", "late start"));
    recovered.receipt(retry, owner, "started", "retry running");
    NodeAssert.equal(recovered.claim(ready), null);
  });
}

test("a sent message cannot complete a dependency without a start receipt", (t) => {
  const { db, restart } = fixture(t);
  office(db);
  db.approve(agent, "allow-agent");
  const controllerClaim = expectClaim(db, controller);
  db.receipt(controllerClaim, owner, "sent", "queued");
  const recovered = restart();
  NodeAssert.throws(() => recovered.receipt(controllerClaim, owner, "completed", "no start"));
  NodeAssert.equal(recovered.claim(ready), null);
  recovered.receipt(controllerClaim, owner, "started", "confirmed running");
  NodeAssert.equal(restart().claim(ready), null);
});

test("a durable hold skips only its item and release still checks project and owner", (t) => {
  const { db, restart } = fixture(t);
  add(db, controller);
  db.approve(controller, "allow-controller");
  db.hold(controller, "maintenance");
  const recovered = restart();
  NodeAssert.equal(recovered.claim(ready), null);
  add(recovered, unrelated);
  recovered.approve(unrelated, "allow-independent");
  const unrelatedClaim = expectClaim(recovered, unrelated);
  recovered.receipt(unrelatedClaim, owner, "started", "running");
  recovered.receipt(unrelatedClaim, owner, "completed", "passed");
  recovered.hold(controller, null);
  NodeAssert.equal(recovered.claim({ ...ready, projectId: "other-project" }), null);
  NodeAssert.equal(recovered.claim({ ...ready, owner: "other-owner" }), null);
  expectClaim(recovered, controller);
});

test("Stop survives recovery and never counts as dependency success", (t) => {
  const { db, restart } = fixture(t);
  office(db);
  db.approve(agent, "allow-agent");
  db.stop(controller, "operator cancelled");
  const recovered = restart();
  NodeAssert.equal(recovered.claim(ready), null);
  add(recovered, unrelated);
  recovered.approve(unrelated, "allow-independent");
  expectClaim(recovered, unrelated);
  NodeAssert.equal(recovered.claim(ready), null);
});

test("failure preserves the reason and blocks only dependent work after recovery", (t) => {
  const { db, restart } = fixture(t);
  office(db);
  db.approve(agent, "allow-agent");
  const claim = expectClaim(db, controller);
  db.receipt(claim, owner, "started", "running");
  db.receipt(claim, owner, "failed", "controller unhealthy");
  const recovered = restart();
  NodeAssert.equal(recovered.inspect(ready)[0]?.reason, "controller unhealthy");
  NodeAssert.equal(recovered.claim(ready), null);
  add(recovered, unrelated);
  recovered.approve(unrelated, "allow-independent");
  expectClaim(recovered, unrelated);
});
