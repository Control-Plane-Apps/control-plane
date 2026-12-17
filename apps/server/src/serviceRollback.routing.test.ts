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

async function deliveryFixture(legacy = false, setup = "") {
  const pair = await fixture(true, false);
  const db = new NodeSqlite.DatabaseSync(pair.update.dbPath);
  try {
    db.exec(`
      INSERT INTO orchestration_command_receipts(command_id,status,result_sequence) VALUES
        ('cp-push:worker:request','accepted',1),('cp-start:cp-push:worker:request','accepted',2),
        ('cp-agent-stop:owner:worker:request','accepted',7);
      ALTER TABLE orchestration_events ADD COLUMN command_id;
      INSERT INTO orchestration_events(sequence,event_type,payload_json,command_id) VALUES
        (4,'thread.session-stop-requested','{}','ordinary'),
        (5,'thread.turn-interrupt-requested','{"turnId":"specific"}','ordinary'),
        (6,'thread.settled','{}','settle');
      CREATE TABLE projection_thread_messages(message_id PRIMARY KEY,thread_id,role,text,source_json);
      INSERT INTO projection_thread_messages VALUES
        ('cp-push:worker:request','manager','user','result','{"threadId":"worker"}'),
        ('request','worker','user','question','{"replyTo":"owner"}'),
        ('other','manager','user','unrelated',NULL);
      CREATE TABLE projection_threads(thread_id PRIMARY KEY,project_id,archived_at,deleted_at,runtime_mode,interaction_mode);
      INSERT INTO projection_threads VALUES ('manager','project',NULL,NULL,'full-access','default');
      CREATE TABLE projection_projects(project_id PRIMARY KEY,deleted_at,assistant_json);
      INSERT INTO projection_projects VALUES ('project',NULL,'{}');
      CREATE TABLE projection_thread_sessions(thread_id PRIMARY KEY,status,active_turn_id);
      INSERT INTO projection_thread_sessions VALUES ('manager','ready',NULL);
      CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state,requested_at,checkpoint_turn_count);
      INSERT INTO projection_turns VALUES ('manager','cp-push:worker:request','turn','completed','now',NULL);
    `);
    if (setup) db.exec(setup);
    if (legacy) {
      db.exec(`
        ALTER TABLE orchestration_events DROP COLUMN command_id;
        ALTER TABLE projection_thread_messages DROP COLUMN source_json;
        ALTER TABLE projection_turns DROP COLUMN state;
        ALTER TABLE projection_threads DROP COLUMN archived_at;
      `);
    }
  } finally {
    db.close();
  }
  NodeFS.copyFileSync(pair.update.dbPath, NodePath.join(pair.directory, "database"));
  NodeFS.writeFileSync(pair.directory + ".seal", await pairSeal(pair.directory, pair.update));
  return pair;
}

for (const mutation of [
  "UPDATE orchestration_events SET command_id='mcp-agent-session-stop:manager' WHERE sequence=4",
  "UPDATE orchestration_events SET command_id='cp-remote-stop:manager' WHERE sequence=5",
  "UPDATE orchestration_events SET stream_id='other' WHERE sequence=6",
  "UPDATE projection_turns SET state='failed'",
  "UPDATE projection_turns SET turn_id=NULL",
  "DELETE FROM projection_turns",
  "INSERT INTO projection_turns VALUES ('manager','other',NULL,'pending','now',NULL)",
  "UPDATE projection_thread_messages SET role='assistant' WHERE rowid=1",
  "UPDATE projection_thread_messages SET thread_id='other' WHERE rowid=1",
  "UPDATE projection_thread_messages SET source_json='{}' WHERE rowid=1",
  "UPDATE projection_thread_messages SET source_json='{}' WHERE rowid=2",
  "UPDATE projection_thread_messages SET thread_id='other' WHERE rowid=2",
  "UPDATE projection_thread_messages SET rowid=9 WHERE rowid=1",
  "UPDATE projection_threads SET archived_at='now'",
  "UPDATE projection_threads SET project_id='other'",
  'UPDATE projection_projects SET assistant_json=\'{"archivedAt":"now"}\'',
  "UPDATE projection_thread_sessions SET active_turn_id='active'",
]) {
  it(`blocks reconciliation drift via ${mutation}`, async () => {
    const { directory, update } = await deliveryFixture();
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec(mutation);
    } finally {
      db.close();
    }
    await expect(verifyRollback(directory, update)).rejects.toThrow("dispatch evidence changed");
  });
}

for (const legacy of [true, false]) {
  it(`accepts stable reconciliation evidence despite unrelated chat edits (legacy = ${legacy})`, async () => {
    const { directory, update } = await deliveryFixture(legacy);
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec("UPDATE projection_thread_messages SET text='edited' WHERE message_id='other'");
    } finally {
      db.close();
    }
    await verifyRollback(directory, update);
  });
}

// Both appends are accepted and unstarted. Dropping the handoff would expose
// the result immediately, even though its own routing evidence is unchanged.
const queuedHandoff = `
  DELETE FROM projection_turns;
  DELETE FROM projection_thread_activities;
  DELETE FROM orchestration_command_receipts;
  DELETE FROM orchestration_events;
  INSERT INTO orchestration_command_receipts(command_id,status,result_sequence) VALUES
    ('cp-send:handoff','accepted',2),('cp-push:worker:request','accepted',3);
  INSERT INTO orchestration_events(sequence,event_type,stream_id,payload_json) VALUES
    (1,'thread.created','worker','{"createdByThreadId":"manager"}'),
    (2,'thread.message-sent','manager','{}'),(3,'thread.message-sent','manager','{}');
  ALTER TABLE projection_threads ADD COLUMN pinned_at;
  ALTER TABLE projection_threads ADD COLUMN settled_at;
  UPDATE projection_threads SET pinned_at='2026-12-01T00:00:00Z';
  INSERT INTO projection_threads(thread_id,project_id) VALUES ('worker','project'),('owner','project');
  UPDATE projection_projects SET assistant_json='{"coordinatorThreadId":"owner"}';
  UPDATE projection_thread_messages SET source_json='{"kind":"agent","threadId":"worker","threadTitle":"Worker"}'
    WHERE message_id='cp-push:worker:request';
  INSERT INTO projection_thread_messages(rowid,message_id,thread_id,role,text,source_json) VALUES
    (0,'cp-send:handoff','manager','user','handoff',
     '{"kind":"agent","threadId":"owner","threadTitle":"Owner","replyTo":"owner","handoffWorkerId":"worker"}');
`;

for (const change of [
  "UPDATE projection_threads SET pinned_at=NULL WHERE thread_id='manager'",
  "UPDATE projection_threads SET settled_at='now' WHERE thread_id='manager'",
  "UPDATE projection_threads SET pinned_at='now' WHERE thread_id='worker'",
  "UPDATE projection_threads SET project_id='other' WHERE thread_id='worker'",
  "UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.coordinatorThreadId','other')",
  "UPDATE projection_projects SET assistant_json=json_set(assistant_json,'$.scope','global')",
  'UPDATE orchestration_events SET payload_json=\'{"createdByThreadId":"other"}\' WHERE sequence=1',
  `UPDATE orchestration_events SET event_type='thread.history-restored',
    payload_json='{"event":{"type":"thread.created","payload":{"createdByThreadId":"other"}}}' WHERE sequence=1`,
]) {
  it(`blocks FIFO handoff drift via ${change}`, async () => {
    const { directory, update } = await deliveryFixture(false, queuedHandoff);
    const db = new NodeSqlite.DatabaseSync(update.dbPath);
    try {
      db.exec(change);
    } finally {
      db.close();
    }
    await expect(verifyRollback(directory, update)).rejects.toThrow("dispatch evidence changed");
  });
}

for (const legacy of [true, false]) {
  it(`allows stable FIFO handoff routes (legacy = ${legacy})`, async () => {
    const setup = legacy
      ? queuedHandoff +
        `
      ALTER TABLE projection_threads DROP COLUMN pinned_at;
      ALTER TABLE projection_threads DROP COLUMN settled_at;
      ALTER TABLE projection_projects DROP COLUMN assistant_json;
    `
      : queuedHandoff;
    const { directory, update } = await deliveryFixture(false, setup);
    await verifyRollback(directory, update);
  });
}

it("ignores an already started send's former FIFO handoff route", async () => {
  const { directory, update } = await deliveryFixture(
    false,
    queuedHandoff +
      `
    INSERT INTO orchestration_command_receipts(command_id,status,result_sequence)
      VALUES ('cp-start:cp-send:handoff','accepted',4);
  `,
  );
  const db = new NodeSqlite.DatabaseSync(update.dbPath);
  try {
    db.exec("UPDATE projection_threads SET pinned_at='now' WHERE thread_id='worker'");
  } finally {
    db.close();
  }
  await verifyRollback(directory, update);
});
