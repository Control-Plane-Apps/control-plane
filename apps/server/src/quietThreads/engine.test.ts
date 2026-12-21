import { quietPageState, quietMessageGroups, foldedAnswers } from "@cp/contracts";
import { readQuietPage } from "./store.ts";
import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { it } from "@effect/vitest";
import { afterEach, expect } from "vite-plus/test";
import { QuietThreadEngine } from "./engine.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const decision = (id: string, at = 0, projectId = "p") => ({
  id,
  projectId,
  statusId: id,
  openedAt: iso(at),
  version: iso(at),
  question: "Keep the site together?",
  recommendation: "Use one project",
  answer: "Keep together",
});
const item = (kind: string, text = kind, at = 0) => ({
  id: "batch",
  projectId: "p",
  statusId: "batch",
  kind,
  text,
  updatedAt: iso(at),
});
let now = 0;
let db: NodeSqlite.DatabaseSync;
function start(path = ":memory:") {
  db = new NodeSqlite.DatabaseSync(path);
  return new QuietThreadEngine(db, () => now);
}
afterEach(() => {
  if (db?.isOpen) db.close();
  now = 0;
});

it.effect("retains 200 routine events once across restart without a timer, revision or alert", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-restart-" });
    const file = path.join(dir, "test.sqlite");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (db?.isOpen) db.close();
      }),
    );
    let engine = start(file);
    for (let i = 0; i < 200; i++) {
      const event = { id: String(i), at: iso(i), source: "team", action: "test" };
      engine.sync("c", { activity: [event, event] });
      if (i === 90) {
        db.close();
        engine = start(file);
      }
    }
    expect(engine.activity("c")).toHaveLength(200);
    expect(engine.read("c")).toMatchObject({ revision: 0, alertIds: [], items: [] });
    expect(engine.nextDeadline()).toBeNull();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("persists the first deadline despite eleven repetitions and deduplicates Assistant alerts", () => {
  const engine = start();
  const decisions = [decision("terms")];
  for (let i = 0; i < 11; i++) {
    now = i * 2700;
    expect(engine.sync("c", { decisions }).revision).toBe(0);
    expect(engine.nextDeadline()).toBe(30000);
  }
  now = 30000;
  expect(engine.due()).toEqual(["c"]);
  const first = engine.sync("c");
  expect(first.alertIds).toHaveLength(1);
  expect(engine.sync("assistant", { decisions, reconnect: true }).alertIds).toEqual([]);
  expect(engine.sync("c", { decisions }).revision).toBe(1);
  expect(engine.nextDeadline()).toBeNull();
  expect(
    engine.sync("assistant", {
      decisions: [...decisions, decision("terms", 0, "other")],
      reconnect: true,
    }).alertIds,
  ).toHaveLength(1);
});

it("amends one summary during a conversation, consumes a requested recap and retains failed delivery", () => {
  const engine = start();
  for (let i = 0; i < 11; i++) {
    engine.sync("c", {
      activity: [{ id: String(i), source: "user", at: iso(i), action: "ask" }],
      items: [item("progress", "team " + i, i)],
    });
    expect(engine.nextDeadline()).toBe(300000);
    now += 1000;
  }
  expect(
    engine.sync("c", { decisions: [decision("terms")], blockingIds: ["terms"] }),
  ).toMatchObject({ revision: 1, items: [{ text: "team 10" }] });
  expect(engine.activity("c")).toHaveLength(11);
  const failed = item("failed", "Delivery failed. Retry after reconnection.", now);
  expect(engine.sync("c", { items: [failed], sequence: 12 }).revision).toBe(2);
  expect(engine.sync("c", { items: [], sequence: 11 }).items).toEqual([failed]);
  engine.sync("c", { items: [item("resolved", "Verified", now + 1)], sequence: 13 });
  expect(engine.nextDeadline()).toBe(now + 60000);
  expect(engine.sync("c", { requested: true }).revision).toBe(3);
  expect(engine.nextDeadline()).toBeNull();
  expect(engine.sync("c", { reconnect: true }).revision).toBe(3);
  expect(engine.markRead("c", 3)?.readRevision).toBe(3);
  expect(engine.markRead("c", 1)?.readRevision).toBe(3);
  expect(engine.markRead("c", 5)?.readRevision).toBe(3);
});

it("keeps exact numbered snapshots while rejecting replaced and answered questions", () => {
  const engine = start();
  const a = decision("site"),
    b = decision("terms");
  engine.sync("c", { decisions: [a, b], requested: true, sequence: 1 });
  engine.sync("c", { decisions: [b, a], requested: true, sequence: 2 });
  expect(engine.decisionAt("c", 1, 2)).toEqual(b);
  expect(engine.decisionAt("c", 2, 2)).toEqual(a);
  engine.sync("c", { decisions: [a], sequence: 3 });
  expect(engine.decisionAt("c", 1, 2)).toBeUndefined();
  engine.sync("c", { decisions: [{ ...decision("site", 10), answer: "Split" }], sequence: 4 });
  expect(engine.decisionAt("c", 1, 1)).toBeUndefined();
  expect(engine.read("c", 1)?.decisions).toEqual([a, b]);
});

it("flushes offline risks on reconnect without checkpoint posts", () => {
  const engine = start();
  now = 500;
  engine.sync("c", { offline: true, items: [item("hold")] });
  now = 700;
  expect(engine.sync("c", { reconnect: true })).toMatchObject({
    revision: 1,
    items: [{ kind: "hold" }],
  });
  expect(engine.offlineDelay("c")).toBe(200);
  expect(engine.sync("c", { reconnect: true }).revision).toBe(1);
});

it("rolls back activity and alert claims if a revision fails to commit", () => {
  const engine = start();
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON quiet_revisions BEGIN SELECT RAISE(ABORT,'fail'); END",
  );
  const input = {
    items: [item("risk")],
    activity: [{ id: "a", at: iso(0), source: "team", action: "hold" }],
  };
  expect(() => engine.sync("c", input)).toThrow("fail");
  expect(engine.activity("c")).toEqual([]);
  db.exec("DROP TRIGGER fail");
  expect(engine.sync("c", input).alertIds).toHaveLength(1);
});

it("rejects replay of a closed version while allowing a fresh question", () => {
  const engine = start();
  const terms = decision("terms");
  engine.sync("c", { decisions: [terms], requested: true });
  engine.sync("c", { answered: [terms] });
  expect(engine.sync("c", { decisions: [terms], reconnect: true }).decisions).toEqual([]);
  expect(
    engine.sync("c", { decisions: [decision("terms", 1)], reconnect: true }).decisions,
  ).toHaveLength(1);
});

it("keeps delivery separate from verification and ignores late receipts after correction", () => {
  const engine = start();
  const source = {
    projectId: "p",
    statusId: "terms",
    version: "v1",
    text: "Use one project",
    updatedAt: iso(0),
  };
  const receipt = (
    stage: "queued" | "delivered" | "failed" | "corrected" | "verified",
    sequence: number,
  ) => engine.sync("c", { handoffs: [{ ...source, stage, sequence }] });
  expect(receipt("queued", 1).items[0]?.kind).toBe("queued");
  expect(receipt("delivered", 2).items[0]?.text).toContain("verification pending");
  expect(receipt("failed", 3).alertIds).toHaveLength(1);
  expect(receipt("delivered", 2).items[0]?.kind).toBe("failed");
  expect(receipt("corrected", 4).items[0]?.kind).toBe("corrected");
  expect(receipt("verified", 5).items[0]?.kind).toBe("corrected");
  expect(engine.handoff("c", "p", "terms")?.stage).toBe("corrected");
});

it("does not defer a finish with continuing traffic and drops transient progress", () => {
  const engine = start();
  engine.sync("c", { items: [item("progress")] });
  now = 2000;
  expect(engine.sync("c", { items: [] }).revision).toBe(0);
  expect(engine.nextDeadline()).toBeNull();
  engine.sync("c", { items: [item("done")] });
  now = 61000;
  engine.sync("c", { items: [item("verified", "Verified with limitations", now)] });
  expect(engine.nextDeadline()).toBe(62000);
  now = 62000;
  expect(engine.sync("c").items[0]?.kind).toBe("verified");
});

it("groups simultaneous risks, persists read state, and permits a single blocking escalation", () => {
  const engine = start();
  const decisions = [decision("terms")];
  engine.sync("c", { decisions, requested: true });
  engine.markRead("c", 1);
  const state = engine.sync("c", { blockingIds: ["terms"], items: [item("hold")] });
  expect(state.alertIds).toHaveLength(2);
  expect(state.readRevision).toBe(1);
  expect(engine.sync("c", { decisions }).revision).toBe(2);
});

it("drops a revoked revision as a unit without moving another answer into its slot", () => {
  const engine = start();
  const a = { ...decision("site"), environmentId: "a", coordinatorThreadId: "owner" };
  const b = { ...a, environmentId: "b" };
  const sync = (rows: (typeof a)[]) =>
    engine.sync("assistant", {
      decisions: rows,
      assistantRoutes: new Set(
        rows.map((d) => JSON.stringify([d.environmentId, d.projectId, d.coordinatorThreadId])),
      ),
      reconnect: true,
    });
  const both = sync([a, b, a]);
  expect(both.decisions).toEqual([a, b]);
  expect(both.alertIds).toEqual([]);
  const revoked = sync([b]);
  expect(revoked.history).toEqual([]);
  expect(engine.read("assistant", both.revision)).toBeUndefined();
  expect(revoked.decisions).toEqual([b]);
  const restored = sync([a, b]);
  expect(restored.history.map((h) => h.revision)).toEqual([revoked.revision]);
  expect(restored.alertIds).toEqual([]);
  expect(engine.decisionAt("assistant", both.revision, 1)).toBeUndefined();
});

it("rebases a missing or stale sidecar on the durable revision and preserves frozen answers", () => {
  const engine = start();
  const projected = {
    ...engine.sync("source", { decisions: [decision("terms")], requested: true }),
    revision: 9,
    readRevision: 8,
    history: [{ revision: 8, updatedAt: iso(0), items: [], decisions: [decision("other")] }],
  };
  engine.sync("stale", { decisions: [decision("wrong")], requested: true });
  for (const id of ["missing", "stale"]) {
    engine.reconcile(id, projected, false);
    expect(engine.read(id, 8)?.decisions[0]?.id).toBe("other");
    expect(engine.read(id)).toEqual(projected);
    const next = engine.sync(id, { decisions: [decision("updated")], blockingIds: ["updated"] });
    expect(next.revision).toBe(10);
    expect(next.history.map((h) => h.revision)).toEqual([8, 9]);
    engine.reconcile(id, projected, false);
    expect(engine.read(id)?.revision).toBe(10);
  }
});

it("retains unpublished finishes across restart before replacing the Status snapshot", () => {
  const engine = start();
  const done = item("done");
  const projected = engine.sync("c", { items: [done] });
  expect(projected.items).toEqual([]);
  now = 30000;
  const restarted = new QuietThreadEngine(db, () => now);
  const pending = restarted.reconcile("c", projected, false);
  expect(pending).toEqual([done]);
  restarted.sync("c", { items: pending, resume: true });
  expect(restarted.nextDeadline()).toBe(60000);
  now = 60000;
  expect(restarted.sync("c").items).toEqual([done]);
});

it("defers one failing thread without blocking a different due thread", () => {
  const engine = start();
  for (const id of ["first", "second"]) engine.sync(id, { decisions: [decision(id)] });
  now = 30000;
  engine.defer("first");
  expect(engine.due()).toEqual(["second"]);
  expect(engine.sync("second").revision).toBe(1);
  expect(engine.nextDeadline()).toBe(31000);
  now = 31000;
  expect(engine.sync("first").revision).toBe(1);
});

it("keeps mixed frozen revisions private across restart until every route is validated", () => {
  let engine = start();
  const a = { ...decision("a"), environmentId: "remote", coordinatorThreadId: "owner" };
  const b = { ...decision("b"), environmentId: "local", coordinatorThreadId: "owner" };
  const sync = (available: boolean, revoked = false) => {
    const decisions = available ? [b, a] : [b];
    return engine.sync("assistant", {
      decisions,
      assistantRoutes: new Set(
        decisions.map((d) => JSON.stringify([d.environmentId, d.projectId, d.coordinatorThreadId])),
      ),
      unavailableRoute: (id) => id === "remote" && !revoked,
    });
  };
  engine.reconcile(
    "assistant",
    {
      revision: 4,
      readRevision: 2,
      updatedAt: iso(0),
      activeCount: 0,
      activity: [],
      items: [],
      decisions: [a, b],
      alertIds: [],
      history: [{ revision: 3, updatedAt: iso(0), items: [], decisions: [b, a] }],
    },
    true,
  );
  const hidden = sync(false);
  expect(hidden.decisions).toEqual([b]);
  expect(hidden.history).toEqual([]);
  expect(engine.decisionAt("assistant", 4, 1)).toBeUndefined();
  engine = new QuietThreadEngine(db, () => now);
  expect(sync(false)).toEqual(hidden);
  const back = sync(true);
  expect(back.history.find((h) => h.revision === 4)?.decisions).toEqual([a, b]);
  expect(engine.decisionAt("assistant", 4, 1)).toEqual(a);
  expect(engine.decisionAt("assistant", 3, 1)).toEqual(b);
  sync(false);
  sync(false, true);
  sync(true);
  expect(engine.read("assistant", 4)).toBeUndefined();
  expect(engine.read("assistant", 3)).toBeUndefined();
});

it("publishes routine waiting after five minutes silently and interrupts on explicit risk", () => {
  const engine = start();
  engine.sync("c", { items: [item("waiting")] });
  expect(engine.nextDeadline()).toBe(300000);
  now = 300000;
  expect(engine.sync("c")).toMatchObject({ items: [{ kind: "waiting" }], alertIds: [] });
  expect(
    engine.sync("c", { items: [item("risk", "Approval withdrawn", now)] }).alertIds,
  ).toHaveLength(1);
});

it("publishes signal changes and removal immediately without a clearing alert", () => {
  const engine = start();
  const sync = (kind?: string) =>
    engine.sync("c", { items: kind ? [item(kind, "Review", ++now)] : [] });
  expect(sync("risk").revision).toBe(1);
  expect(sync("hold")).toMatchObject({ revision: 2, history: [{ items: [{ kind: "risk" }] }] });
  expect(sync("waiting")).toMatchObject({
    revision: 3,
    items: [{ kind: "waiting" }],
    alertIds: [],
  });
  expect(engine.nextDeadline()).toBeNull();
  expect(sync("risk").revision).toBe(4);
  const cleared = sync();
  expect(cleared).toMatchObject({ revision: 5, items: [], alertIds: [] });
  expect(cleared.history.at(-1)?.items[0]?.kind).toBe("risk");
  expect(engine.nextDeadline()).toBeNull();
});

it("persists receipt transitions without creating unread work or replaying duplicates", () => {
  const engine = start();
  const receipt = {
    projectId: "p",
    coordinatorThreadId: "t",
    statusId: "s",
    messageId: "m",
    version: iso(0),
    answeredAt: iso(0),
    stage: "queued" as const,
  };
  const queued = engine.sync("t", { answerReceipts: [receipt] });
  expect(queued.receiptRevision).toBe(1);
  const delivered = { ...receipt, stage: "delivered" as const };
  const resumed = new QuietThreadEngine(db, () => now);
  for (let i = 0; i < 2; i++) {
    const state = resumed.sync("t", { answerReceipts: [delivered] });
    expect(state.receiptRevision).toBe(2);
    expect(state.revision).toBe(queued.revision);
    expect(state.answerReceipts).toEqual([delivered]);
  }
});

it.effect("restores only the requested page's evidence after the live window rolls over", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "quiet-pages-" });
    const file = path.join(dir, "history.sqlite");
    const engine = start(file);
    const activity = Array.from({ length: 240 }, (_, i) => ({
      id: "turn:t" + i,
      turnId: "t" + i,
      threadId: "worker",
      source: "Worker",
      action: "Agent turn",
      at: iso(i),
      boardStatusId: "row",
    }));
    const answerReceipts = activity.map((event, i) => ({
      messageId: "answer" + i,
      answeredAt: event.at,
      version: event.at,
      projectId: "p",
      coordinatorThreadId: "c",
      statusId: "row" + i,
      stage: "confirmed" as const,
    }));
    engine.sync("c", { activity, answerReceipts });
    const failed = {
      ...answerReceipts[0]!,
      messageId: "failed",
      stage: "failed" as const,
      retryable: true,
    };
    engine.sync("c", { answerReceipts: [failed, ...answerReceipts] });
    const archived = readQuietPage(file, "c", [
      { messageId: "failed", role: "user", turnId: null },
    ]);
    const copy = archived.get("failed")?.answers?.[0];
    expect(copy?.stage).toBe("failed");
    expect(copy?.retryable).toBeUndefined();
    db.close();
    const state = start(file).read("c")!;
    expect(state.activity).toHaveLength(200);
    expect(state.answerReceipts).toHaveLength(200);
    const messages = activity.flatMap((event, i) => [
      { id: "answer" + i, role: "user", turnId: null },
      { id: "reply" + i, role: "assistant", turnId: event.turnId, quiet: true },
    ]);
    const load = () =>
      Array.from({ length: 8 }, (_, i) => {
        const page = messages.slice(i * 60, (i + 1) * 60);
        const rows = page.map((m) => ({ ...m, messageId: m.id }));
        const evidence = readQuietPage(file, "c", rows);
        expect(evidence.size).toBe(60);
        expect(readQuietPage(file, "other", rows).size).toBe(0);
        return page.map((m) => ({ ...m, quietEvidence: evidence.get(m.id)! }));
      }).flat();
    for (const page of [load(), load()]) {
      const merged = quietPageState(state, page);
      expect(merged.activity).toEqual(activity);
      expect(merged.answerReceipts).toEqual(answerReceipts);
      expect(foldedAnswers(merged)).toHaveLength(240);
      const groups = quietMessageGroups({ quietThread: merged, messages: page, coordinator: true });
      expect(groups.hidden.map((m) => m.id)).toEqual(activity.map((_, i) => "reply" + i));
      expect(groups.visible).toHaveLength(240);
    }
    db.close();
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("backfills an equal-revision 139 sidecar before the live receipts roll off", () => {
  const engine = start();
  const old = {
    projectId: "p",
    coordinatorThreadId: "c",
    statusId: "row",
    messageId: "old",
    version: iso(0),
    answeredAt: iso(0),
    stage: "confirmed" as const,
  };
  engine.sync("c", { items: [item("risk")], answerReceipts: [old] });
  const live = { ...old, messageId: "live", stage: "queued" as const };
  const state = engine.sync("c", { answerReceipts: [live] });
  db.exec("DROP TABLE quiet_answers; DROP TABLE quiet_evidence_recovered");
  const projected = {
    ...state,
    receiptRevision: 3,
    answerReceipts: [{ ...live, stage: "delivered" as const }],
  };
  for (let i = 0; i < 2; i++) {
    const restarted = new QuietThreadEngine(db);
    restarted.reconcile("c", projected, false);
    restarted.sync("c", { answerReceipts: [] });
    const rows = db.prepare("SELECT data FROM quiet_answers ORDER BY message").all();
    expect(rows.map((row) => JSON.parse(String(row.data)))).toEqual([
      projected.answerReceipts[0],
      old,
    ]);
  }
});
