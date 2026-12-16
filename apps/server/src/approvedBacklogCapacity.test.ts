// @effect-diagnostics nodeBuiltinImport:off - synthetic SQLite fixtures.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { test, type TestContext } from "vite-plus/test";
import { openBacklog } from "./approvedBacklog.ts";

const base = { projectId: "fixture", owner: "team", available: true, hold: null };
const release = [{ kind: "capacity-released", projectId: null }] as const;
const first = {
  projectId: base.projectId,
  assignmentId: "job",
  phaseId: "check",
  destinationId: "office-1",
};
const second = { ...first, assignmentId: "independent", destinationId: "mac" };
const refusal = {
  ...first,
  decisionId: "approved",
  attempt: 1,
  result: { reason: "capacity controller: hold" },
};
const offer = {
  ...second,
  decisionId: "approved",
  attempt: 1,
  result: { offer: { environmentId: "mac", expiresAt: 101 } },
};
const gates = { ...base, capacity: { now: 100, checks: [refusal, offer] } };

function fixture(t: TestContext) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "offline-capacity-"));
  const path = NodePath.join(dir, "fixture.sqlite");
  let db = openBacklog(path);
  t.onTestFinished(() => {
    db.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  for (const id of [first, second])
    db.add({
      ...id,
      owner: base.owner,
      action: "verify",
      stopCondition: "failed",
      dependencies: [],
    });
  db.approve(first, "approved");
  return {
    db,
    reopen() {
      db.close();
      db = openBacklog(path);
      return db;
    },
  };
}

test("refused destination stays pending while an independent approved phase advances once", (t) => {
  const { db, reopen } = fixture(t);
  db.approve(second, "approved");
  const recovered = reopen();
  NodeAssert.deepEqual(
    recovered.inspect(gates).map((row) => row.reason),
    [refusal.result.reason, null],
  );
  NodeAssert.deepEqual(
    recovered.newIdleGaps(gates).map((g) => g.reason),
    ["Ready to claim"],
  );
  const claim = recovered.reconsider([...release, ...release], gates);
  NodeAssert.ok(claim);
  NodeAssert.equal(claim.assignmentId, second.assignmentId);
  NodeAssert.equal(claim.destinationId, second.destinationId);
  const again = reopen();
  NodeAssert.equal(again.reconsider(release, gates), null);
  NodeAssert.equal(again.claim(base), null);
  NodeAssert.deepEqual(
    again.list().map((row) => [row.destinationId, row.attempt]),
    [
      ["office-1", 0],
      ["mac", 1],
    ],
  );
});

test("a release cannot bypass approval, item hold, global hold or Stop", (t) => {
  const { db, reopen } = fixture(t);
  NodeAssert.equal(db.reconsider(release, gates), null);
  db.approve(second, "approved");
  db.hold(second, "operator hold");
  const recovered = reopen();
  NodeAssert.equal(recovered.reconsider(release, gates), null);
  recovered.hold(second, null);
  NodeAssert.equal(recovered.reconsider(release, { ...gates, hold: "global hold" }), null);
  recovered.stop(second, "cancelled");
  NodeAssert.equal(reopen().reconsider(release, gates), null);
});

test("offers are scoped to one destination, approval, phase and next attempt", (t) => {
  const { db, reopen } = fixture(t);
  db.approve(second, "approved");
  for (const checks of [
    [],
    [offer, offer],
    [{ ...offer, decisionId: "old" }],
    [{ ...offer, attempt: 2 }],
    [{ ...offer, destinationId: "other" }],
    [{ ...offer, phaseId: "other" }],
    [{ ...offer, result: { offer: { environmentId: "other", expiresAt: 101 } } }],
  ]) {
    NodeAssert.equal(db.claim({ ...base, capacity: { now: 100, checks } }), null);
  }
  NodeAssert.equal(db.claim({ ...base, capacity: { ...gates.capacity, now: 101 } }), null);
  const claim = db.claim(gates);
  NodeAssert.ok(claim);
  db.receipt(claim, base.owner, "not-delivered", "verified absent");
  NodeAssert.equal(reopen().reconsider(release, gates), null);
});
