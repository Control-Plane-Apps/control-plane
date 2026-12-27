// @effect-diagnostics nodeBuiltinImport:off - synthetic offline checks.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { test } from "vite-plus/test";
import { openBacklog } from "./approvedBacklog.ts";

type Id = { projectId: string; assignmentId: string; phaseId: string };
type Item = Id & { owner: string; action: string; stopCondition: string; dependencies: Id[] };
type Row = Id & { attempt: number };
type Kind = "sent" | "started" | "completed" | "not-delivered";

export interface Store {
  add(item: Item): void;
  approve(id: Id, decisionId: string): void;
  claim(input: { projectId: string; owner: string; available: true; hold: null }): Row | null;
  receipt(row: Row, owner: string, kind: Kind, evidence: string): void;
  close(): void;
}

const id = { projectId: "synthetic", assignmentId: "recovery", phaseId: "verify" };
const owner = "fixture-owner";

function claim(store: Store) {
  return store.claim({ projectId: id.projectId, owner, available: true, hold: null });
}

function take(store: Store) {
  const row = claim(store);
  NodeAssert.ok(row, "expected a claim");
  const { projectId, assignmentId, phaseId, attempt } = row;
  NodeAssert.deepEqual({ projectId, assignmentId, phaseId }, id);
  NodeAssert.ok(Number.isSafeInteger(attempt));
  // Capture the ticket as the sender saw it, even if the adapter returns mutable rows.
  return { ...id, attempt };
}

function withPair<T>(open: () => Store, run: (a: Store, b: Store) => T): T {
  const a = open();
  try {
    const b = open();
    try {
      NodeAssert.notEqual(a, b, "open must return independent handles");
      return run(a, b);
    } finally {
      b.close();
    }
  } finally {
    a.close();
  }
}

/** Call with a factory that opens independent handles on one fresh synthetic database. */
export function verifyRace(open: () => Store) {
  const first = withPair(open, (a, b) => {
    a.add({
      ...id,
      owner,
      action: "Verify synthetic recovery",
      stopCondition: "Verification recorded",
      dependencies: [],
    });
    b.approve({ ...id }, "fixture-decision");
    const ticket = take(a);
    NodeAssert.equal(claim(b), null, "second handle claimed in-flight work");
    // Crash after the send could have happened but before its receipt was recorded.
    return ticket;
  });

  const retry = withPair(open, (a, b) => {
    NodeAssert.equal(claim(b), null, "restart retried an ambiguous send");
    a.receipt({ ...first }, owner, "not-delivered", "confirmed-absent");
    const ticket = take(b);
    NodeAssert.ok(ticket.attempt > first.attempt, "retry reused the old attempt");
    a.receipt({ ...first }, owner, "not-delivered", "confirmed-absent");
    NodeAssert.throws(
      () => a.receipt({ ...first }, owner, "not-delivered", "different-proof"),
      "accepted changed evidence for an old attempt",
    );
    NodeAssert.throws(
      () => a.receipt({ ...first }, owner, "sent", "late-send"),
      "accepted stale send",
    );
    NodeAssert.equal(claim(a), null, "old receipt released the retry");
    b.receipt({ ...ticket }, owner, "sent", "retry-send");
    a.receipt({ ...ticket }, owner, "started", "retry-start");
    b.receipt({ ...ticket }, owner, "completed", "retry-result");
    return ticket;
  });

  withPair(open, (a, b) => {
    a.receipt({ ...retry }, owner, "completed", "retry-result");
    NodeAssert.throws(
      () => b.receipt({ ...retry }, owner, "completed", "other-result"),
      "accepted conflicting completion",
    );
    NodeAssert.equal(claim(b), null, "completed work became claimable");
  });
}

test("rejects an adapter that forgets an ambiguous send on restart", () => {
  const ticket = { ...id, attempt: 1 };
  const claims = [ticket, null, ticket];
  let closed = 0;
  NodeAssert.throws(
    () =>
      verifyRace(() => ({
        add() {},
        approve() {},
        claim: () => claims.shift() ?? null,
        receipt: () => NodeAssert.fail("unexpected receipt"),
        close: () => closed++,
      })),
    /restart retried an ambiguous send/,
  );
  NodeAssert.equal(closed, 4);
});

test("two independent SQLite handles reconcile the same attempt across restarts", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phase-race-"));
  try {
    verifyRace(() => openBacklog(NodePath.join(dir, "offline.sqlite")));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
