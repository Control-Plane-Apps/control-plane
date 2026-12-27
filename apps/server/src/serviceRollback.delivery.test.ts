// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import * as Reader from "./serviceReader.ts";
import { pairSeal, verifyRollback } from "./serviceRollback.ts";

async function fixture(root: string, projection?: unknown, event?: unknown) {
  const directory = NodePath.join(root, "runtime", "updates", "trial");
  NodeFS.mkdirSync(directory, { recursive: true });
  const update = {
    id: "trial",
    fromVersion: "0.0.121",
    targetVersion: "0.0.122",
    status: "pending",
    dbPath: NodePath.join(root, "state.sqlite"),
  } as const;
  const db = new NodeSqlite.DatabaseSync(update.dbPath);
  try {
    const requestId = "cp-push:worker:request";
    const kind = "provider.turn.start.failed";
    db.exec(`
      CREATE TABLE projection_thread_messages(thread_id, message_id, role, source_json);
      INSERT INTO projection_thread_messages VALUES ('manager','${requestId}','user','{"threadId":"worker"}');
      CREATE TABLE orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status,error);
      INSERT INTO orchestration_command_receipts VALUES
        ('${requestId}','thread','manager','2026-12-17T00:00:00Z',1,'accepted',NULL),
        ('cp-start:${requestId}','thread','manager','2026-12-17T00:00:01Z',2,'accepted',NULL);
      CREATE TABLE projection_turns(thread_id,pending_message_id,turn_id,state);
      CREATE TABLE projection_thread_activities(thread_id,kind,payload_json);
      CREATE TABLE orchestration_events(sequence,aggregate_kind,stream_id,event_type,payload_json);
    `);
    db.prepare("INSERT INTO projection_thread_activities VALUES ('manager',?,?)").run(
      kind,
      JSON.stringify({ requestId, resultDelivery: projection }),
    );
    db.prepare(
      "INSERT INTO orchestration_events VALUES (3,'thread','manager','thread.activity-appended',?)",
    ).run(
      JSON.stringify({
        threadId: "manager",
        activity: { kind, payload: { requestId, resultDelivery: event } },
      }),
    );
    // The older retry selector ignores resultDelivery. This fixture has a single
    // boundary after the start and no Stop, settlement or cancellation.
    expect(
      db
        .prepare(`
      SELECT m.message_id FROM projection_thread_messages m
      JOIN orchestration_command_receipts a ON a.command_id=m.message_id AND a.status='accepted'
      JOIN orchestration_command_receipts s ON s.command_id='cp-start:'||m.message_id AND s.status='accepted'
      JOIN projection_thread_activities f ON f.thread_id=m.thread_id AND f.kind='provider.turn.start.failed'
        AND json_extract(f.payload_json,'$.requestId')=m.message_id
      JOIN orchestration_events e ON e.stream_id=m.thread_id AND e.sequence>s.result_sequence
        AND e.aggregate_kind='thread' AND e.event_type='thread.activity-appended'
        AND json_extract(e.payload_json,'$.activity.kind')=f.kind
        AND json_extract(e.payload_json,'$.activity.payload.requestId')=m.message_id
      WHERE m.role='user' AND m.message_id GLOB 'cp-push:*'
        AND NOT EXISTS (SELECT 1 FROM projection_turns WHERE thread_id=m.thread_id AND pending_message_id=m.message_id)
        AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts WHERE command_id='cp-retry:'||m.message_id)
    `)
        .all(),
    ).toEqual([{ message_id: requestId }]);
  } finally {
    db.close();
  }
  NodeFS.copyFileSync(update.dbPath, NodePath.join(directory, "database"));
  NodeFS.writeFileSync(directory + ".seal", await pairSeal(directory, update));
  return () => verifyRollback(directory, update);
}

function temporaryRoot() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollback-delivery-"));
  onTestFinished(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  return root;
}

it.each([
  ["both", "uncertain", "uncertain"],
  ["projection only", "uncertain", undefined],
  ["event only", undefined, "uncertain"],
  ["deferred", "registry-deferred", "registry-deferred"],
] as const)("protects unchanged failed delivery evidence (%s)", async (_, projection, event) => {
  const root = temporaryRoot();
  const verify = await fixture(root, projection, event);
  await expect(verify()).rejects.toThrow(/unverified .*reader/);
  const trust = vi.spyOn(Reader, "trustedServiceReader").mockResolvedValue(true);
  try {
    await verify();
    expect(trust).toHaveBeenCalledWith(root, "0.0.121");
  } finally {
    trust.mockRestore();
  }
});

it.each([
  ["projection", "future", undefined],
  ["event", undefined, "future"],
  ["explicit null", null, null],
] as const)("rejects unknown delivery markers (%s)", async (_, projection, event) => {
  const root = temporaryRoot();
  const verify = await fixture(root, projection, event);
  await expect(verify()).rejects.toThrow(/unknown resultDelivery/);
});

it("allows an unchanged ordinary failed start without delivery markers", async () => {
  const root = temporaryRoot();
  const verify = await fixture(root);
  await verify();
});

it.each(["projection", "event"])(
  "detects a changed %s marker even with a compatible reader",
  async (source) => {
    const root = temporaryRoot();
    const verify = await fixture(root, "uncertain", "uncertain");
    const db = new NodeSqlite.DatabaseSync(NodePath.join(root, "state.sqlite"));
    try {
      db.exec(
        source === "projection"
          ? "UPDATE projection_thread_activities SET payload_json=json_set(payload_json,'$.resultDelivery','registry-deferred')"
          : "UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.activity.payload.resultDelivery','registry-deferred')",
      );
    } finally {
      db.close();
    }
    const trust = vi.spyOn(Reader, "trustedServiceReader").mockResolvedValue(true);
    try {
      await expect(verify()).rejects.toThrow(/dispatch evidence changed/);
    } finally {
      trust.mockRestore();
    }
  },
);
