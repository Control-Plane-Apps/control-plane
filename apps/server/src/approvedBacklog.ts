// @effect-diagnostics nodeBuiltinImport:off - isolated offline SQLite adapter.
import * as NodeSqlite from "node:sqlite";

type PhaseId = { projectId: string; assignmentId: string; phaseId: string };
type Item = PhaseId & {
  owner: string;
  dependencies: PhaseId[];
  action: string;
  stopCondition: string;
};
type Gates = { projectId: string; owner: string; available: boolean; hold: string | null };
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
  return waiting ? "Waiting for " + key(waiting) : null;
}

// Offline only. The caller supplies an isolated store and trusted decisions.
// Nothing here sends work. A claim is a durable intent, never proof of a start.
export function openBacklog(path: string) {
  const db = new NodeSqlite.DatabaseSync(required(path));
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS approved_phases (
      id TEXT PRIMARY KEY, body TEXT NOT NULL
    ) STRICT`);

  function read() {
    const rows = new Map<string, Row>();
    for (const record of db.prepare("SELECT id, body FROM approved_phases ORDER BY rowid").all()) {
      const row: Row = JSON.parse(String(record.body));
      if (key(row) !== record.id) throw new Error("Invalid phase identity");
      rows.set(record.id, row);
    }
    return rows;
  }

  // Serialize selection with the durable write, including across two open handles.
  function write<T>(change: (rows: Map<string, Row>) => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = change(read());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function save(row: Row) {
    db.prepare(`INSERT INTO approved_phases VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(key(row), JSON.stringify(row));
    return row;
  }

  function update(id: PhaseId, change: (row: Row) => void) {
    return write((rows) => {
      const row = rows.get(key(id));
      if (!row) throw new Error("Unknown phase");
      change(row);
      return save(row);
    });
  }

  return {
    close: () => db.close(),
    list: () => [...read().values()],
    inspect(gates: Gates) {
      const rows = read();
      return [...rows.values()]
        .filter((row) => row.projectId === gates.projectId)
        .map((row) => ({ ...row, reason: blocked(row, rows, gates) }));
    },
    add(item: Item) {
      return write((rows) => {
        const id = key(item);
        if (rows.has(id)) throw new Error("Phase already exists");
        const dependencies = item.dependencies.map((dep) => {
          if (dep.projectId !== item.projectId || key(dep) === id)
            throw new Error("Invalid dependency");
          return { projectId: dep.projectId, assignmentId: dep.assignmentId, phaseId: dep.phaseId };
        });
        return save({
          projectId: item.projectId,
          assignmentId: item.assignmentId,
          phaseId: item.phaseId,
          owner: required(item.owner),
          action: required(item.action),
          stopCondition: required(item.stopCondition),
          dependencies,
          status: "pending",
          attempt: 0,
          decisionId: null,
          hold: null,
          stoppedBecause: null,
          receipts: [],
        });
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
    claim(gates: Gates) {
      return write((rows) => {
        for (const row of rows.values()) {
          if (blocked(row, rows, gates) !== null) continue;
          row.status = "claimed";
          row.attempt++;
          return save(row);
        }
        return null;
      });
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
        const uncertain = row.status === "claimed" || row.status === "sent";
        if (kind === "not-delivered" && uncertain) row.status = "pending";
        else if (kind === "sent" && row.status === "claimed") row.status = "sent";
        else if (kind === "started" && uncertain) row.status = "started";
        else if (kind === "failed" && row.status === "started") {
          row.status = "stopped";
          row.stoppedBecause = evidence;
        } else if (kind === "completed" && row.status === "started") row.status = "completed";
        else throw new Error("Invalid receipt transition");
        row.receipts.push({ attempt, kind, evidence });
      });
    },
  };
}
