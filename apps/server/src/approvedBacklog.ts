import { reconsiderProjects, type BacklogEvent } from "./approvedBacklogEvents.ts";
import { idleGaps } from "./approvedBacklogGaps.ts";
import { openPhaseStore } from "./approvedBacklogStore.ts";

type PhaseId = { projectId: string; assignmentId: string; phaseId: string };
type Item = PhaseId & {
  owner: string;
  dependencies: PhaseId[];
  action: string;
  stopCondition: string;
  destinationId?: string;
};
// An event only wakes the queue. The caller supplies the capacity owner's
// current result for the next attempt, never a reusable grant from SQLite.
type CapacityCheck = PhaseId & {
  decisionId: string;
  attempt: number;
  destinationId: string;
  result: { reason: string } | { offer: { environmentId: string; expiresAt: number } };
};
type Gates = {
  projectId: string;
  owner: string;
  available: boolean;
  hold: string | null;
  capacity?: { now: number; checks: readonly CapacityCheck[] };
};
type Receipt = {
  attempt: number;
  kind: "sent" | "started" | "completed" | "failed" | "not-delivered";
  evidence: string;
};
type Row = Item & {
  status: "pending" | "claimed" | "sent" | "started" | "completed" | "stopped";
  attempt: number;
  decisionId: string | null;
  hold: string | null;
  stoppedBecause: string | null;
  receipts: Receipt[];
};

function required(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing backlog field");
  return value;
}

function key(id: PhaseId) {
  return JSON.stringify([required(id.projectId), required(id.assignmentId), required(id.phaseId)]);
}

function advance(row: Row, kind: Receipt["kind"], evidence: string) {
  const uncertain = row.status === "claimed" || row.status === "sent";
  if (kind === "not-delivered" && uncertain) row.status = "pending";
  else if (kind === "sent" && row.status === "claimed") row.status = "sent";
  else if (kind === "started" && uncertain) row.status = "started";
  else if (kind === "failed" && row.status === "started") {
    row.status = "stopped";
    row.stoppedBecause = evidence;
  } else if (kind === "completed" && row.status === "started") row.status = "completed";
  else throw new Error("Invalid receipt transition");
}

// Reject malformed or contradictory snapshots before they can unlock a dependent
// phase. A missing delivery receipt never implies permission to retry.
function decodeRow(value: unknown): Row {
  const row = value as Row;
  key(row);
  required(row.action);
  if (row.destinationId !== undefined) required(row.destinationId);
  required(row.owner);
  required(row.stopCondition);
  if (row.decisionId !== null) required(row.decisionId);
  if (row.hold !== null) required(row.hold);
  if (
    !Array.isArray(row.dependencies) ||
    row.dependencies.some((dep) => dep.projectId !== row.projectId || key(dep) === key(row))
  )
    throw new Error("Invalid dependency");
  if (
    !Number.isSafeInteger(row.attempt) ||
    row.attempt < 0 ||
    (row.attempt > 0 && !row.decisionId) ||
    !Array.isArray(row.receipts)
  )
    throw new Error("Invalid attempt history");

  const replay: Row = { ...row, status: "pending", attempt: 0, stoppedBecause: null };
  function claimAttempt(attempt: number) {
    if (replay.status === "pending" && attempt === replay.attempt + 1) {
      replay.status = "claimed";
      replay.attempt++;
    }
    if (attempt !== replay.attempt) throw new Error("Invalid receipt attempt");
  }
  for (const receipt of row.receipts) {
    claimAttempt(receipt.attempt);
    advance(replay, receipt.kind, required(receipt.evidence));
  }
  claimAttempt(row.attempt);
  if (row.status === "stopped" && replay.status !== "completed" && replay.status !== "stopped") {
    required(row.stoppedBecause ?? "");
  } else if (row.status !== replay.status || row.stoppedBecause !== replay.stoppedBecause) {
    throw new Error("Inconsistent phase history");
  }
  return row;
}

function capacityReason(row: Row, capacity: Gates["capacity"]) {
  if (row.destinationId === undefined) return capacity ? "Explicit destination required" : null;
  if (!capacity) return "Capacity check required";
  const matches = capacity.checks.filter(
    (check) =>
      key(check) === key(row) &&
      check.attempt === row.attempt + 1 &&
      check.decisionId === row.decisionId &&
      check.destinationId === row.destinationId,
  );
  const [check] = matches;
  if (!check || matches.length !== 1) return "Unique capacity check required";
  if ("reason" in check.result) return required(check.result.reason);
  const { environmentId, expiresAt } = check.result.offer;
  if (environmentId !== row.destinationId) return "Wrong capacity destination";
  if (
    !Number.isSafeInteger(capacity.now) ||
    capacity.now < 0 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= capacity.now
  )
    return "Stale capacity decision";
  return null;
}

function blocked(row: Row, rows: Map<string, Row>, gates: Gates) {
  switch (row.status) {
    case "stopped":
      return row.stoppedBecause ?? "Stopped";
    case "completed":
      return "Completed";
    case "started":
      return "Running";
    case "sent":
      return "No start receipt. Reconcile before retry";
    case "claimed":
      return "Delivery unknown. Reconcile before retry";
    case "pending":
      break;
    default:
      throw new Error("Invalid backlog state");
  }
  if (row.projectId !== gates.projectId || row.owner !== gates.owner)
    return "Different owner or project";
  if (!row.decisionId) return "Approval required";
  if (row.hold !== null) return row.hold;
  if (gates.hold !== null) return required(gates.hold);
  if (gates.available !== true) return "Capacity unavailable";
  const waiting = row.dependencies.find((id) => rows.get(key(id))?.status !== "completed");
  return waiting ? "Waiting for " + key(waiting) : capacityReason(row, gates.capacity);
}

// Offline only. The caller supplies an isolated store and trusted decisions.
// Nothing here sends work. A claim is a durable intent, never proof of a start.
export function openBacklog(path: string) {
  const { read, write, recordGaps, close } = openPhaseStore<Row>(required(path), key, decodeRow);

  function update(id: PhaseId, change: (row: Row) => void) {
    return write((rows) => {
      const row = rows.get(key(id));
      if (!row) throw new Error("Unknown phase");
      change(row);
      return row;
    });
  }

  function claim(gates: Gates, events?: readonly BacklogEvent[]) {
    return write((rows) => {
      if (events) {
        const hasPending = [...rows.values()].some(
          (row) => row.projectId === gates.projectId && row.status === "pending",
        );
        if (
          !reconsiderProjects(events, [
            { projectId: gates.projectId, hasPending, stopped: gates.hold !== null },
          ]).length
        )
          return null;
      }
      for (const row of rows.values()) {
        if (blocked(row, rows, gates) !== null) continue;
        row.status = "claimed";
        row.attempt++;
        return row;
      }
      return null;
    });
  }
  function inspect(rows: Map<string, Row>, gates: Gates) {
    return [...rows.values()]
      .filter((row) => row.projectId === gates.projectId)
      .map((row) => ({ ...row, reason: blocked(row, rows, gates) }));
  }
  return {
    close,
    list: () => [...read().values()],
    inspect: (gates: Gates) => inspect(read(), gates),
    add(item: Item) {
      return write((rows) => {
        const id = key(item);
        if (rows.has(id)) throw new Error("Phase already exists");
        const dependencies = item.dependencies.map((dep) => {
          if (dep.projectId !== item.projectId || key(dep) === id)
            throw new Error("Invalid dependency");
          return { projectId: dep.projectId, assignmentId: dep.assignmentId, phaseId: dep.phaseId };
        });
        return {
          projectId: item.projectId,
          assignmentId: item.assignmentId,
          phaseId: item.phaseId,
          owner: required(item.owner),
          ...(item.destinationId === undefined
            ? {}
            : { destinationId: required(item.destinationId) }),
          action: required(item.action),
          stopCondition: required(item.stopCondition),
          dependencies,
          status: "pending",
          attempt: 0,
          decisionId: null,
          hold: null,
          stoppedBecause: null,
          receipts: [],
        };
      });
    },
    approve(id: PhaseId, decisionId: string) {
      return update(id, (row) => {
        if (row.status !== "pending" || (row.decisionId && row.decisionId !== decisionId))
          throw new Error("Cannot replace decision");
        row.decisionId = required(decisionId);
      });
    },
    hold(id: PhaseId, reason: string | null) {
      return update(id, (row) => {
        row.hold = reason === null ? null : required(reason);
      });
    },
    stop(id: PhaseId, reason: string) {
      return update(id, (row) => {
        if (row.status === "completed" || row.status === "stopped") return;
        row.stoppedBecause = required(reason);
        row.status = "stopped";
      });
    },
    claim: (gates: Gates) => claim(gates),
    reconsider: (events: readonly BacklogEvent[], gates: Gates) => claim(gates, events),
    newIdleGaps(gates: Gates) {
      return recordGaps((rows) =>
        idleGaps(
          inspect(rows, gates).filter((row) => row.owner === gates.owner),
          new Set(),
        ),
      );
    },
    receipt(
      id: PhaseId & { attempt: number },
      owner: string,
      kind: Receipt["kind"],
      evidence: string,
    ) {
      return update(id, (row) => {
        if (row.owner !== owner) throw new Error("Wrong owner");
        const attempt = id.attempt;
        required(evidence);
        if (
          row.receipts.some(
            (r) => r.attempt === attempt && r.kind === kind && r.evidence === evidence,
          )
        )
          return;
        if (attempt !== row.attempt) throw new Error("Stale attempt");
        advance(row, kind, evidence);
        row.receipts.push({ attempt, kind, evidence });
      });
    },
  };
}
