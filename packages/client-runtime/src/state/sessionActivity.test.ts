import { TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { sessionActivityLabel } from "./sessionActivity.ts";

const earlier = "2026-12-01T13:00:00Z";
const later = "2026-12-01T13:05:00Z";

describe("live context compaction", () => {
  const turnId = TurnId.make("active");
  const session = { status: "running", activeTurnId: turnId, updatedAt: earlier } as const;
  const latest = { turnId, state: "running", requestedAt: earlier } as const;
  const start = { kind: "context-compaction.started", turnId, createdAt: later, sequence: 2 };
  const end = { ...start, kind: "context-compaction", sequence: 3 };

  it("requires a real start and resolves replayed automatic events in sequence order", () => {
    expect(sessionActivityLabel([], session, latest)).toBeNull();
    expect(sessionActivityLabel([end], session, latest)).toBeNull();
    const unsequenced = { kind: start.kind, turnId, createdAt: later };
    const completed = { ...unsequenced, kind: end.kind };
    expect(sessionActivityLabel([completed, unsequenced], session, latest)).toBeNull();
    expect(sessionActivityLabel([start, start], session, latest)).toBe("Compacting context…");
    expect(sessionActivityLabel([end, start, end, start], session, latest)).toBeNull();
    expect(sessionActivityLabel([end, { ...start, sequence: 4 }], session, latest)).toBe(
      "Compacting context…",
    );
  });

  it("clears the indicator on failure, cancellation, interruption and thread changes", () => {
    for (const kind of [
      "context-compaction.ended",
      "context-compaction.failed",
      "runtime.error",
      "provider.turn.start.failed",
    ]) {
      expect(sessionActivityLabel([start, { ...end, kind }], session, latest)).toBeNull();
    }
    for (const status of ["stopped", "error", "ready", "interrupted"] as const) {
      expect(sessionActivityLabel([start], { ...session, status }, latest)).toBeNull();
    }
    expect(sessionActivityLabel([start], session, { ...latest, state: "interrupted" })).toBeNull();
    const other = TurnId.make("different");
    expect(sessionActivityLabel([start], { ...session, activeTurnId: other }, null)).toBeNull();
    expect(sessionActivityLabel([], null, null)).toBeNull();
  });

  it("settles manual compaction without a provider turn and ignores old starts", () => {
    const starting = { status: "starting", activeTurnId: null, updatedAt: earlier } as const;
    const manual = { ...start, turnId: null };
    expect(sessionActivityLabel([manual], starting, null)).toBe("Compacting context…");
    expect(sessionActivityLabel([manual, { ...end, turnId: null }], starting, null)).toBeNull();
    const next = { ...starting, updatedAt: "2026-12-01T13:10:00Z" };
    expect(sessionActivityLabel([manual], next, null)).toBe("Compacting context…");
    expect(sessionActivityLabel([manual], next, null, next.updatedAt)).toBeNull();
  });
});

describe("coordinator session rotation", () => {
  const session = { status: "starting", activeTurnId: null, updatedAt: earlier } as const;
  const start = {
    kind: "session-rotation.started",
    payload: { rotationId: "session-rotation:t:10" },
    turnId: null,
    createdAt: later,
  };
  const label = "Rotating coordinator session…";
  const end = { ...start, kind: "session-rotation.completed", createdAt: "2026-12-01T13:05:01Z" };

  it("shows a single rotation on reconnect and clears it when switching threads", () => {
    expect(sessionActivityLabel([], session, null)).toBeNull();
    expect(sessionActivityLabel([start, start], session, null)).toBe(label);
    expect(sessionActivityLabel([], session, null)).toBeNull();
    expect(sessionActivityLabel(structuredClone([start]), session, null)).toBe(label);
    expect(sessionActivityLabel([end, start, start], session, null)).toBeNull();
    expect(sessionActivityLabel([start, { ...end, createdAt: later }], session, null)).toBeNull();
  });

  it("never relabels rotation as compaction", () => {
    const compact = { ...start, kind: "context-compaction.started" };
    expect(sessionActivityLabel([compact, start], session, null)).toBe(label);
    expect(sessionActivityLabel([start, compact, end], session, null)).toBeNull();
  });

  it("clears interrupted rotations even when no terminal activity arrived", () => {
    for (const status of ["interrupted", "stopped", "error", "ready", "running"] as const) {
      expect(sessionActivityLabel([start], { ...session, status }, null)).toBeNull();
    }
    for (const kind of [
      "session-rotation.cancelled",
      "session-rotation.failed",
      "provider.turn.start.failed",
      "runtime.error",
    ]) {
      expect(sessionActivityLabel([start, { ...end, kind }], session, null)).toBeNull();
    }
    const next = { ...session, updatedAt: end.createdAt };
    expect(sessionActivityLabel([start], next, null)).toBe(label);
    expect(sessionActivityLabel([start], next, null, next.updatedAt)).toBeNull();
    const previous = { ...end, payload: { rotationId: "session-rotation:t:9" } };
    expect(sessionActivityLabel([start, previous], next, null)).toBe(label);
  });
});
