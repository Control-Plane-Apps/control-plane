// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { pairSeal, retainedEvidence, verifyRollback } from "./serviceRollback.ts";

async function fixture(routing: boolean, deferred: boolean, boundary?: string) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollback-routing-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const directory = NodePath.join(root, "runtime", "updates", "trial");
  NodeFS.mkdirSync(directory, { recursive: true });
  const update = {
    id: "trial",
    fromVersion: "0.0.121",
    targetVersion: "0.0.122",
    dbPath: NodePath.join(root, "state.sqlite"),
    status: "pending",
  } as const;
  const db = new NodeSqlite.DatabaseSync(update.dbPath);
  try {
    db.exec(`
      CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error);
      CREATE TABLE projection_thread_activities(thread_id,kind,payload_json);
      INSERT INTO projection_thread_activities VALUES ('manager','provider.turn.start.failed','{"requestId":"cp-push:worker:request"}');
      CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,event_type,payload_json
        ${routing ? ",aggregate_kind DEFAULT 'thread',stream_id DEFAULT 'manager'" : ""});
    `);
    db.prepare(
      "INSERT INTO orchestration_events(sequence,event_type,payload_json) VALUES (3,'thread.activity-appended',?)",
    ).run(
      JSON.stringify({
        threadId: "manager",
        activity: {
          kind: "provider.turn.start.failed",
          payload: {
            requestId: "cp-push:worker:request",
            resultDelivery: deferred ? "registry-deferred" : undefined,
          },
        },
      }),
    );
    if (boundary) {
      db.prepare(
        "INSERT INTO orchestration_events(sequence,event_type,payload_json) VALUES (4,?,?)",
      ).run(boundary, JSON.stringify({ threadId: "manager" }));
    }
  } finally {
    db.close();
  }
  NodeFS.copyFileSync(update.dbPath, NodePath.join(directory, "database"));
  NodeFS.writeFileSync(directory + ".seal", await pairSeal(directory, update));
  return { directory, update };
}

for (const mutation of ["stream_id='other'", "aggregate_kind='project'"]) {
  it(`blocks a deferred event with only ${mutation} changed`, async () => {
    const { directory, update } = await fixture(true, true);
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec(`UPDATE orchestration_events SET ${mutation}`);
    } finally {
      db.close();
    }
    await expect(verifyRollback(directory, update)).rejects.toThrow("dispatch evidence changed");
  });
}

for (const routing of [true, false]) {
  it(`preserves unchanged evidence with routing columns present = ${routing}`, async () => {
    const { directory, update } = await fixture(routing, true);
    const witness = await retainedEvidence(update);
    expect(
      await retainedEvidence({ ...update, dbPath: NodePath.join(directory, "database") }),
    ).toBe(witness);
    // Matching protected evidence still needs a trusted bundled reader.
    await expect(verifyRollback(directory, update, undefined, witness)).rejects.toThrow(
      "unverified result delivery",
    );
  });

  it(`accepts unchanged ordinary events with routing columns present = ${routing}`, async () => {
    const { directory, update } = await fixture(routing, false);
    await verifyRollback(directory, update);
  });
}

for (const [boundary, mutation] of [
  ["thread.session-stop-requested", "stream_id='other'"],
  ["thread.session-stop-requested", "aggregate_kind='project'"],
  ["thread.session-stop-requested", "event_type='thread.turn-interrupt-requested'"],
  ["thread.turn-interrupt-requested", "stream_id='other'"],
  ["thread.turn-interrupt-requested", "payload_json=json_set(payload_json,'$.turnId','target')"],
  [undefined, "stream_id='other'"],
  [undefined, "payload_json=json_set(payload_json,'$.activity.payload.requestId','other')"],
] as const) {
  it(`blocks retry boundary changes to ${boundary ?? "ordinary failure"} via ${mutation}`, async () => {
    const { directory, update } = await fixture(true, !!boundary, boundary);
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec(`UPDATE orchestration_events SET ${mutation} WHERE sequence=${boundary ? 4 : 3}`);
    } finally {
      db.close();
    }
    await expect(verifyRollback(directory, update)).rejects.toThrow("dispatch evidence changed");
  });
}

for (const routing of [true, false]) {
  it(`checks projected retry boundary with routing columns present = ${routing}`, async () => {
    const { directory, update } = await fixture(routing, false, "thread.session-stop-requested");
    await verifyRollback(directory, update);
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec("UPDATE projection_thread_activities SET thread_id='other'");
    } finally {
      db.close();
    }
    await expect(verifyRollback(directory, update)).rejects.toThrow("dispatch evidence changed");
  });
}
