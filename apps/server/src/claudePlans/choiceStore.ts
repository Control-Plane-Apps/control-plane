import * as NodeSqlite from "node:sqlite";

import type { ClaudePlanRole } from "@t3tools/contracts";

interface StoredChoice {
  readonly revision: number;
  readonly identity: string | null;
  readonly accountId: string | null;
}

const initialChoice: StoredChoice = { revision: 0, identity: null, accountId: null };

/** Kept outside settings.json so older servers can still save provider settings. */
export class ClaudePlanChoiceStore {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(path: string) {
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS claude_plan_choices (
      owner TEXT NOT NULL, instance TEXT NOT NULL, role TEXT NOT NULL,
      revision INTEGER NOT NULL, identity TEXT, accountId TEXT,
      PRIMARY KEY (owner, instance, role)
    ) STRICT`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS claude_plan_receipts (
      owner TEXT NOT NULL, machine TEXT NOT NULL, instance TEXT NOT NULL, role TEXT NOT NULL,
      revision INTEGER NOT NULL, status TEXT NOT NULL, running INTEGER,
      PRIMARY KEY(owner, machine, instance, role)
    ) STRICT`);
  }

  close() {
    this.db.close();
  }

  /** One row per legacy role. Both mirror the global choice once the owner converges them. */
  private row(owner: string, instance: string, role: ClaudePlanRole): StoredChoice {
    const row = this.db
      .prepare(
        "SELECT revision, identity, accountId FROM claude_plan_choices WHERE owner=? AND instance=? AND role=?",
      )
      .get(owner, instance, role);
    return row
      ? {
          revision: Number(row.revision),
          identity: row.identity === null ? null : String(row.identity),
          accountId: row.accountId === null ? null : String(row.accountId),
        }
      : initialChoice;
  }

  private write(owner: string, instance: string, role: ClaudePlanRole, choice: StoredChoice) {
    this.db
      .prepare(`INSERT INTO claude_plan_choices (owner, instance, role, revision, identity, accountId)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner, instance, role) DO UPDATE SET
      revision=excluded.revision, identity=excluded.identity, accountId=excluded.accountId`)
      .run(owner, instance, role, choice.revision, choice.identity, choice.accountId);
  }

  /**
   * The one Claude account every thread uses. The Projects row is canonical:
   * it was the choice for most work before the roles merged, and a peer whose
   * owner still keeps two choices follows it for Assistant threads too.
   */
  get(owner: string, instance: string): StoredChoice {
    return this.row(owner, instance, "projects");
  }

  /** The row a legacy role-scoped delivery or receipt refers to. */
  getRole(owner: string, instance: string, role: ClaudePlanRole): StoredChoice {
    return this.row(owner, instance, role);
  }

  /**
   * Owner only. Rewrites a split choice from before the merge as the Projects
   * choice for both roles, under a revision newer than either, so peers that
   * still route by role receive it as an ordinary switch. Returns whether it wrote.
   */
  converge(owner: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const instances = this.db
        .prepare("SELECT DISTINCT instance FROM claude_plan_choices WHERE owner=?")
        .all(owner)
        .map((row) => String(row.instance));
      let wrote = false;
      for (const instance of instances) {
        const projects = this.row(owner, instance, "projects");
        const assistant = this.row(owner, instance, "assistant");
        if (
          projects.revision === assistant.revision &&
          projects.identity === assistant.identity &&
          projects.accountId === assistant.accountId
        )
          continue;
        const next = { ...projects, revision: Math.max(projects.revision, assistant.revision) + 1 };
        this.write(owner, instance, "projects", next);
        this.write(owner, instance, "assistant", next);
        wrote = true;
      }
      this.db.exec("COMMIT");
      return wrote;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appliedAccount(
    owner: string,
    receiver: string,
    instance: string,
    role: ClaudePlanRole,
    revision: number,
    identity: string | null,
  ) {
    const applied = this.row(owner, instance, role);
    return applied.revision === revision &&
      applied.identity === identity &&
      this.receipt(owner, receiver, instance, role, revision) === "switched"
      ? applied.accountId
      : null;
  }

  receipt(
    owner: string,
    machine: string,
    instance: string,
    role: ClaudePlanRole,
    revision: number,
  ): "switched" | "needsSignIn" | "updateRequired" | "waiting" {
    const status = this.db
      .prepare(
        "SELECT status FROM claude_plan_receipts WHERE owner=? AND machine=? AND instance=? AND role=? AND revision=?",
      )
      .get(owner, machine, instance, role, revision)?.status;
    return status === "switched" || status === "needsSignIn" || status === "updateRequired"
      ? status
      : "waiting";
  }

  running(
    owner: string,
    machine: string,
    instance: string,
    role: ClaudePlanRole,
    revision: number,
  ) {
    const count = this.db
      .prepare(
        "SELECT running FROM claude_plan_receipts WHERE owner=? AND machine=? AND instance=? AND role=? AND revision=?",
      )
      .get(owner, machine, instance, role, revision)?.running;
    return typeof count === "number" ? count : null;
  }

  acknowledge(
    owner: string,
    machine: string,
    instance: string,
    role: ClaudePlanRole,
    revision: number,
    status: string,
    running: number | null,
  ) {
    this.db
      .prepare(`INSERT INTO claude_plan_receipts VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner,machine,instance,role) DO UPDATE SET revision=excluded.revision,status=excluded.status,running=excluded.running
      WHERE excluded.revision >= revision`)
      .run(owner, machine, instance, role, revision, status, running);
  }

  assignments(owner: string) {
    return this.db
      .prepare("SELECT instance, role, revision, identity FROM claude_plan_choices WHERE owner=?")
      .all(owner);
  }

  /** A pending identity fences older deliveries while the previous account remains active. */
  receive(
    owner: string,
    instance: string,
    role: ClaudePlanRole,
    revision: number,
    identity: string | null,
    matchedAccount: string | null,
    receiver?: string,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.row(owner, instance, role);
      if (
        revision < previous.revision ||
        (revision === previous.revision && identity !== previous.identity)
      ) {
        throw new Error("Stale Claude plan revision.");
      }
      const waiting = identity !== null && matchedAccount === null;
      this.write(owner, instance, role, {
        revision,
        identity,
        accountId: waiting ? previous.accountId : matchedAccount,
      });
      if (receiver)
        this.acknowledge(
          owner,
          receiver,
          instance,
          role,
          revision,
          waiting ? "needsSignIn" : "switched",
          null,
        );
      this.db.exec("COMMIT");
      return waiting ? ("needsSignIn" as const) : ("switched" as const);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * The owner compares and increments in the same write transaction, and
   * writes both legacy role rows so every peer version gets the same account.
   */
  set(
    owner: string,
    instance: string,
    expectedRevision: number,
    accountId: string | null,
    identity: string | null,
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.row(owner, instance, "projects");
      const assistant = this.row(owner, instance, "assistant");
      if (previous.revision !== expectedRevision)
        throw new Error("The choice changed. Refresh and try again.");
      const revision = Math.max(previous.revision, assistant.revision) + 1;
      const next = { revision, identity, accountId };
      this.write(owner, instance, "projects", next);
      this.write(owner, instance, "assistant", next);
      this.db.exec("COMMIT");
      return { previous, revision };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
