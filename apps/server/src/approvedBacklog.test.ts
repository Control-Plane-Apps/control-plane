// @effect-diagnostics nodeBuiltinImport:off - synthetic SQLite fixtures.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test } from "vite-plus/test";
import { openBacklog } from "./approvedBacklog.ts";

const gates = { projectId: "p", owner: "team", available: true, hold: null };
const phase = {
  projectId: "p",
  assignmentId: "a",
  phaseId: "b",
  owner: "team",
  action: "test",
  dependencies: [],
  stopCondition: "abort",
};

test("two handles cannot claim the same phase, even after stale negative receipts", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "offline-queue-"));
  const path = NodePath.join(dir, "fixture.sqlite");
  const first = openBacklog(path);
  const second = openBacklog(path);
  try {
    first.add(phase);
    first.approve(phase, "decision");
    const one = first.claim(gates);
    NodeAssert.ok(one);
    NodeAssert.equal(second.claim(gates), null);
    NodeAssert.match(second.inspect(gates)[0]?.reason ?? "", /unknown/);
    NodeAssert.throws(() => second.receipt(one, "other", "not-delivered", "no"));
    second.receipt(one, "team", "not-delivered", "absent");
    const two = second.claim(gates);
    NodeAssert.ok(two);
    NodeAssert.equal(two.attempt, 2);
    first.receipt(one, "team", "not-delivered", "absent");
    NodeAssert.throws(() => first.receipt(one, "team", "not-delivered", "different"));
    NodeAssert.equal(first.claim(gates), null);
    second.receipt(two, "team", "sent", "message");
    NodeAssert.match(first.inspect(gates)[0]?.reason ?? "", /No start/);
    first.stop(phase, "cancelled");
    NodeAssert.throws(() => second.receipt(two, "team", "started", "late"));
    NodeAssert.throws(() => second.approve(phase, "again"));
    second.hold(phase, null);
    NodeAssert.equal(second.inspect(gates)[0]?.reason, "cancelled");
    NodeAssert.equal(second.claim(gates), null);
  } finally {
    first.close();
    second.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("an imported task cannot supply its own approval or overwrite approved work", () => {
  const db = openBacklog(":memory:");
  try {
    const task = { ...phase, decisionId: "injected", status: "completed" };
    db.add(task);
    NodeAssert.equal(db.claim(gates), null);
    NodeAssert.throws(() => db.approve(phase, " "));
    db.approve(phase, "explicit");
    NodeAssert.throws(() => db.add({ ...phase, action: "different" }));
    NodeAssert.throws(() => db.approve(phase, "different"));
    NodeAssert.equal(db.claim(gates)?.action, phase.action);
  } finally {
    db.close();
  }
});
