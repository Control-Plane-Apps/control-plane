// @effect-diagnostics nodeBuiltinImport:off - isolated synthetic restart tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { test, type TestContext } from "vite-plus/test";
import { openBacklog } from "./approvedBacklog.ts";

const phase = {
  projectId: "fixture",
  owner: "worker",
  assignmentId: "a",
  phaseId: "check",
  action: "verify",
  stopCondition: "failed",
  dependencies: [],
};
const gates = { ...phase, available: true, hold: null };

function seed(t: TestContext) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phase-store-"));
  t.onTestFinished(() => NodeFS.rmSync(dir, { force: true, recursive: true }));
  const path = NodePath.join(dir, "data.sqlite");
  const db = openBacklog(path);
  try {
    db.add(phase);
    db.approve(phase, "explicit");
  } finally {
    db.close();
  }
  return path;
}

function sql(path: string, statement: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

test("aborted write does not consume an attempt or produce a claim", (t) => {
  const path = seed(t);
  sql(
    path,
    `CREATE TRIGGER interrupt BEFORE UPDATE ON approved_phases BEGIN SELECT RAISE(ROLLBACK,'interrupted'); END;`,
  );
  const db = openBacklog(path);
  try {
    NodeAssert.throws(() => db.claim(gates), /interrupted/);
    NodeAssert.equal(db.list()[0]?.attempt, 0);
  } finally {
    db.close();
  }
  sql(path, "DROP TRIGGER interrupt");
  const recovered = openBacklog(path);
  try {
    NodeAssert.equal(recovered.claim(gates)?.attempt, 1);
  } finally {
    recovered.close();
  }
});

test("a recovered retry preserves all evidence and cannot duplicate a start", (t) => {
  const path = seed(t);
  const db = openBacklog(path);
  try {
    const first = db.claim(gates);
    NodeAssert.ok(first);
    db.receipt(first, phase.owner, "sent", "queued");
    db.receipt(first, phase.owner, "not-delivered", "confirmed absent");
    const second = db.claim(gates);
    NodeAssert.ok(second);
    db.receipt(second, phase.owner, "started", "running");
  } finally {
    db.close();
  }
  const recovered = openBacklog(path);
  try {
    NodeAssert.equal(recovered.claim(gates), null);
    const [row] = recovered.list();
    NodeAssert.ok(row);
    NodeAssert.deepEqual(
      row.receipts.map((r) => [r.attempt, r.evidence]),
      [
        [1, "queued"],
        [1, "confirmed absent"],
        [2, "running"],
      ],
    );
    recovered.receipt(row, phase.owner, "completed", "verified");
  } finally {
    recovered.close();
  }
});

for (const [field, value] of Object.entries({ status: "completed", attempt: 2, decisionId: " " })) {
  test("invalid persisted " + field + " fails closed", (t) => {
    const path = seed(t);
    const raw = new NodeSqlite.DatabaseSync(path);
    try {
      raw.prepare("UPDATE approved_phases SET body=json_set(body,?,?)").run("$." + field, value);
    } finally {
      raw.close();
    }
    const db = openBacklog(path);
    try {
      NodeAssert.throws(() => db.claim(gates));
    } finally {
      db.close();
    }
  });
}
