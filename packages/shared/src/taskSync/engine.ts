/**
 * Task Sync engine: keeps this server's tasks in step with the account's
 * cloud task store. Plain TypeScript over injected storage, client and
 * dispatch, so it tests against an in-memory cloud.
 *
 * The cloud is the source of truth for task records. The server keeps a
 * mirror of the cloud's records (tasks, periods, commitments) and an outbox
 * of local edits, pushed with last-writer-wins whole records like the
 * account's other apps. Pulled records reach the event store through one
 * internal command; Control Plane-only data (links, proposals, handoffs)
 * never leaves this machine. A proposal is pushed only once accepted.
 */
import {
  addTaskDays,
  compareTaskOrder,
  taskPeriodFor,
  isProposedTask,
  type Task,
  type TaskHome,
  type TaskHorizon,
  type TaskIntent,
  type TaskRecurrence,
  type TaskSyncStatus,
  type TaskSyncSubscription,
} from "@cp/contracts";
import {
  controlPlaneIntentsFromLucive,
  controlPlaneTasksFromLucive,
  lucivePlacementOf,
  luciveRecurrenceOf,
} from "../taskSyncRecords.ts";

import {
  TASK_SYNC_MAX_ROWS,
  TaskSyncCloudError,
  type TaskSyncCloudClient,
  type WireMembershipFull,
  type WirePeriodFull,
  type WireTaskWithSeq,
} from "./cloudClient.ts";
import { planCommitmentRollover } from "./rollover.ts";

type Wire = Record<string, unknown>;

export interface TaskSyncPersistedState {
  readonly version: 1;
  account?: { email: string };
  cursor: number;
  weekStartsOn: number;
  lastSyncedAt?: string;
  subscription?: TaskSyncSubscription;
  inactive?: boolean;
  /** Set once the first full pull ran and local-only tasks were uploaded. */
  initialMergeDone?: boolean;
  /**
   * Focus lines set here on a period another device had already created. The
   * cloud keeps the other device's row, so the focus is written onto it once
   * the pull has brought that row in (period id to focus).
   */
  focusRetry?: Record<string, string>;
  /**
   * The mirror holds pulled records that have not reached the task list yet.
   * Saved with the cursor, because the cloud will not send those rows again:
   * after a failed page or a crash the next pull still applies them.
   */
  applyPending?: boolean;
  mirror: {
    tasks: Record<string, WireTaskWithSeq>;
    periods: Record<string, WirePeriodFull>;
    memberships: Record<string, WireMembershipFull>;
  };
  outbox: {
    tasks: Record<string, Wire>;
    periods: Record<string, Wire>;
    memberships: Record<string, Wire>;
  };
}

export function emptyTaskSyncState(): TaskSyncPersistedState {
  return {
    version: 1,
    cursor: 0,
    weekStartsOn: 1,
    mirror: { tasks: {}, periods: {}, memberships: {} },
    outbox: { tasks: {}, periods: {}, memberships: {} },
  };
}

export interface TaskSyncApply {
  readonly tasks: ReadonlyArray<Task>;
  readonly removedTaskIds: ReadonlyArray<string>;
  /** Cloud record versions, including tombstones, for the event-store writer. */
  readonly removedTaskVersions: Readonly<Record<string, string>>;
  readonly intents: ReadonlyArray<TaskIntent>;
  readonly removedIntents: ReadonlyArray<{ horizon: TaskHorizon; startsOn: string }>;
}

/**
 * What a commitment rollover pass did. `local`: no synced account, so every
 * task is this machine's own. `waiting`: synced, but the account's week start
 * has not arrived this session (or the first merge is pending), so nothing
 * may move yet. `done`: synced commitments were handled; the caller must not
 * rewrite any task in `syncedTaskIds` itself.
 */
export type TaskSyncRolloverResult =
  | { readonly state: "local" | "waiting" }
  | {
      readonly state: "done";
      readonly syncedTaskIds: ReadonlySet<string>;
      readonly retired: number;
      readonly created: number;
    };

export interface TaskSyncEngineDeps {
  readonly client: TaskSyncCloudClient | null;
  readonly loadState: () => Promise<TaskSyncPersistedState>;
  readonly saveState: (state: TaskSyncPersistedState) => Promise<void>;
  readonly getToken: () => Promise<string | null>;
  readonly setToken: (token: string | null) => Promise<void>;
  /**
   * Applies pulled records to the event store (`task.sync.apply`). Must reject
   * when they were not stored, so the next sync applies them again.
   */
  readonly apply: (changes: TaskSyncApply) => Promise<void>;
  /** The server's current tasks and intents. */
  readonly readLocal: () => Promise<{
    tasks: ReadonlyArray<Task>;
    intents: ReadonlyArray<TaskIntent>;
  }>;
  readonly onWeekStart?: (day: number) => void;
  /**
   * After a sync that applied pulled records, or first heard the account's
   * week start this session. Not called for a rollover's own apply.
   */
  readonly onApplied?: () => void;
  readonly deviceName: string;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly log?: (message: string, detail?: unknown) => void;
}

// The mirror includes pending edits, even ones queued during a push.
// Once a deletion has synced, its version must still guard later pages.
// Never use local receipt time: a real restore can predate receipt.
type VersionedRecord = Pick<WireTaskWithSeq, "updatedAt" | "deletedAt">;
function staleReplay(stored: VersionedRecord | undefined, incoming: VersionedRecord): boolean {
  if (stored === undefined) return false;
  const order = Date.parse(stored.updatedAt) - Date.parse(incoming.updatedAt);
  return order > 0 || (order === 0 && stored.deletedAt !== null && incoming.deletedAt === null);
}

const PULL_PAGE_GUARD = 200;

const OFFLINE_MESSAGE =
  "Couldn't reach Control Plane's servers. Changes are saved here and will sync.";

/** How long a background availability answer is trusted before asking again. */
export const TASK_SYNC_AVAILABILITY_TTL_MS = 3 * 60 * 60 * 1000;

function toWireRecurrence(recurrence: TaskRecurrence): Wire {
  return luciveRecurrenceOf(recurrence);
}

function sameRecurrence(wire: unknown, recurrence: TaskRecurrence): boolean {
  if (typeof wire !== "object" || wire === null) return false;
  const w = wire as Record<string, unknown>;
  const endDate = typeof w.endAfterDate === "string" ? w.endAfterDate.slice(0, 10) : null;
  return (
    w.frequency === recurrence.frequency &&
    w.interval === recurrence.interval &&
    JSON.stringify(w.daysOfWeek ?? null) === JSON.stringify(recurrence.daysOfWeek ?? null) &&
    (w.dayOfMonth ?? null) === (recurrence.dayOfMonth ?? null) &&
    (w.endAfterCount ?? null) === (recurrence.endAfterCount ?? null) &&
    endDate === (recurrence.endAfterDate ?? null)
  );
}

export class TaskSyncEngine {
  private state: TaskSyncPersistedState | null = null;
  private syncing = false;
  /** Settles when the sync in flight finishes, so a fresh sync can start after it. */
  private syncSettled: Promise<void> = Promise.resolve();
  private lastError: string | undefined;
  private availability: { available: boolean; checkedAtMs: number } | null = null;
  /** Local pre-launch preview: this install treats Task Sync as available. */
  private preview = false;
  /** Whether `/changes` reported the account's week start since this process started. */
  private weekStartReceived = false;
  private appliedSinceNotify = false;
  /** Counts changes marked `applyPending`, so an apply never clears a later one's mark. */
  private unappliedChanges = 0;
  /** The last availability check could not reach the service (offline). */
  private availabilityUnreachable = false;
  private readonly deps: TaskSyncEngineDeps;

  constructor(deps: TaskSyncEngineDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now();
  }

  private async load(): Promise<TaskSyncPersistedState> {
    if (this.state === null) {
      const loaded = await this.deps.loadState();
      // Two first callers must share one state, or one caller's edits are lost.
      if (this.state === null) {
        this.state = loaded;
        this.deps.onWeekStart?.(loaded.weekStartsOn);
      }
    }
    return this.state;
  }

  private async save(): Promise<void> {
    if (this.state !== null) await this.deps.saveState(this.state);
  }

  private pendingCount(state: TaskSyncPersistedState): number {
    return (
      Object.keys(state.outbox.tasks).length +
      Object.keys(state.outbox.periods).length +
      Object.keys(state.outbox.memberships).length
    );
  }

  /**
   * Asks the service whether Task Sync is switched on, unless the last
   * answer is younger than `maxAgeMs`. Until it says yes, Task Sync shows
   * "coming soon": no sign-in and no sync, and tasks stay local.
   */
  async refreshAvailability(maxAgeMs = TASK_SYNC_AVAILABILITY_TTL_MS): Promise<boolean> {
    const client = this.deps.client;
    if (client === null) return false;
    if (this.preview) {
      this.availability = { available: true, checkedAtMs: this.now().getTime() };
      return true;
    }
    const nowMs = this.now().getTime();
    if (this.availability !== null && nowMs - this.availability.checkedAtMs < maxAgeMs) {
      return this.availability.available;
    }
    let available: boolean;
    try {
      available = await client.availability();
    } catch (error) {
      if (!(error instanceof TaskSyncCloudError && error.reason === "network")) {
        this.availability = { available: false, checkedAtMs: nowMs };
        return false;
      }
      // Offline: not an answer. Keep the last one and ask again next time,
      // so a device that comes back online syncs straight away.
      this.availabilityUnreachable = true;
      return this.availability?.available ?? false;
    }
    this.availabilityUnreachable = false;
    this.availability = { available, checkedAtMs: nowMs };
    return available;
  }

  /**
   * Turns the local preview on or off. On, Task Sync skips the service's
   * availability answer for this install only; the service still enforces
   * sign-in and the subscription. Off, the next check asks the service again.
   */
  setPreview(enabled: boolean): void {
    this.preview = enabled;
    this.availability = null;
  }

  private async requireAvailable(): Promise<void> {
    if (!(await this.refreshAvailability())) throw new TaskSyncCloudError("unavailable");
  }

  /**
   * The account this device holds the synced task list for: signed in, past
   * its first merge and not inactive. Null otherwise (signed out, sync off, a
   * fresh sign-in still merging), when this device's list is not the account's.
   */
  async syncedAccount(): Promise<string | null> {
    if (this.deps.client === null) return null;
    const state = await this.load();
    if (state.account === undefined || state.initialMergeDone !== true) return null;
    if (state.inactive === true) return null;
    if ((await this.deps.getToken()) === null) return null;
    return state.account.email;
  }

  /**
   * Ids of the live tasks this device keeps in step with the synced account
   * (pulled, or queued for upload). Empty when signed out or sync is off.
   */
  async syncedTaskIds(): Promise<ReadonlySet<string>> {
    if (this.deps.client === null) return new Set();
    const state = await this.load();
    if (state.account === undefined) return new Set();
    return new Set(
      Object.values(state.mirror.tasks)
        .filter((task) => !task.isTemplate && task.deletedAt === null)
        .map((task) => task.id),
    );
  }

  async status(): Promise<TaskSyncStatus> {
    const state = await this.load();
    const base = {
      ...(this.preview ? { preview: true } : {}),
      pendingChanges: this.pendingCount(state),
      weekStartsOn: state.weekStartsOn,
      ...(state.lastSyncedAt !== undefined ? { lastSyncedAt: state.lastSyncedAt } : {}),
      ...(state.subscription !== undefined ? { subscription: state.subscription } : {}),
    };
    if (this.deps.client === null) return { state: "unavailable", ...base };
    // A signed-in device that has not reached the service yet (offline since
    // launch) stays signed in: its edits queue and sync once it is back.
    const unanswered = this.availability === null && state.account !== undefined;
    if (this.availability?.available !== true && !unanswered) {
      return { state: "coming-soon", ...base };
    }
    if (state.account === undefined || (await this.deps.getToken()) === null) {
      return { state: "signed-out", ...base };
    }
    const account = { account: state.account };
    if (state.inactive === true) return { state: "inactive", ...account, ...base };
    if (this.syncing) return { state: "syncing", ...account, ...base };
    if (this.lastError !== undefined) {
      return { state: "error", ...account, ...base, error: this.lastError };
    }
    return { state: "synced", ...account, ...base };
  }

  private requireClient(): TaskSyncCloudClient {
    if (this.deps.client === null) throw new TaskSyncCloudError("unavailable");
    return this.deps.client;
  }

  private async requireToken(): Promise<string> {
    const token = await this.deps.getToken();
    if (token === null) throw new TaskSyncCloudError("signed-out");
    return token;
  }

  async requestCode(email: string): Promise<void> {
    await this.requireAvailable();
    const trimmed = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) throw new TaskSyncCloudError("invalid-email");
    await this.requireClient().requestCode(trimmed);
  }

  /** Signs in, then merges: cloud records win, local-only tasks upload. */
  async verify(email: string, code: string): Promise<TaskSyncStatus> {
    await this.requireAvailable();
    const client = this.requireClient();
    const result = await client.verify({
      email: email.trim().toLowerCase(),
      code: code.replace(/\s+/g, ""),
      deviceName: this.deps.deviceName,
    });
    await this.deps.setToken(result.token);
    const fresh = emptyTaskSyncState();
    this.state = { ...fresh, account: { email: result.email } };
    // A new account's weeks start on the default until its own setting arrives.
    this.deps.onWeekStart?.(this.state.weekStartsOn);
    this.weekStartReceived = false;
    this.lastError = undefined;
    await this.save();
    await this.refreshSubscription().catch(() => undefined);
    // Not `sync`: one that began before the sign-in would skip the merge.
    await this.syncFresh();
    return this.status();
  }

  /** Signs out of the account. Tasks stay on this machine. */
  async signOut(): Promise<TaskSyncStatus> {
    const token = await this.deps.getToken();
    if (token !== null && this.deps.client !== null) await this.deps.client.revoke(token);
    await this.deps.setToken(null);
    this.state = emptyTaskSyncState();
    this.deps.onWeekStart?.(this.state.weekStartsOn);
    this.weekStartReceived = false;
    this.lastError = undefined;
    await this.save();
    return this.status();
  }

  async refreshSubscription(): Promise<TaskSyncSubscription | undefined> {
    await this.requireAvailable();
    const client = this.requireClient();
    const token = await this.requireToken();
    const state = await this.load();
    state.subscription = await client.subscription(token);
    if (state.subscription.status !== "inactive") state.inactive = false;
    await this.save();
    return state.subscription;
  }

  async checkoutUrl(): Promise<string> {
    await this.requireAvailable();
    return this.requireClient().checkout(await this.requireToken());
  }

  async portalUrl(): Promise<string> {
    await this.requireAvailable();
    return this.requireClient().portal(await this.requireToken());
  }

  /** Push the outbox, then pull until caught up. Safe to call any time. */
  /** A full sync that starts after any sync already in flight, so its pull is fresh. */
  async syncFresh(): Promise<void> {
    while (this.syncing) await this.syncSettled;
    await this.sync();
  }

  async sync(): Promise<void> {
    if (this.syncing || this.deps.client === null) return;
    // Claimed before the first await, so two callers never sync at once.
    this.syncing = true;
    let settleSync = () => {};
    this.syncSettled = new Promise((resolve) => {
      settleSync = resolve;
    });
    try {
      await this.syncOnce();
    } finally {
      this.syncing = false;
      settleSync();
    }
    if (this.appliedSinceNotify) {
      this.appliedSinceNotify = false;
      this.deps.onApplied?.();
    }
  }

  private async syncOnce(): Promise<void> {
    if (!(await this.refreshAvailability())) {
      if (this.availabilityUnreachable && (await this.load()).account !== undefined) {
        this.lastError = OFFLINE_MESSAGE;
      }
      return;
    }
    const token = await this.deps.getToken();
    const state = await this.load();
    if (token === null || state.account === undefined) return;
    try {
      if (state.initialMergeDone === true) await this.push(token);
      const requeued = await this.pull(token);
      // A focus put back on another device's period goes up straight away.
      if (requeued && state.initialMergeDone === true) await this.push(token);
      if (state.initialMergeDone !== true) {
        await this.uploadLocalOnly();
        await this.push(token);
      }
      const wasInactive = state.inactive === true || state.subscription?.status === "inactive";
      state.inactive = false;
      state.lastSyncedAt = this.now().toISOString();
      // Just subscribed: read the renewal date and manage link once.
      if (wasInactive) await this.refreshSubscription().catch(() => undefined);
      this.lastError = undefined;
      // The one write of a check that found nothing: `lastSyncedAt` is shown
      // to the user and must survive a restart.
      await this.save();
    } catch (error) {
      if (error instanceof TaskSyncCloudError && error.reason === "inactive") {
        state.inactive = true;
        this.lastError = undefined;
        await this.save();
      } else if (error instanceof TaskSyncCloudError && error.reason === "signed-out") {
        // The account revoked this device: back to local-only.
        await this.deps.setToken(null);
        this.state = emptyTaskSyncState();
        this.deps.onWeekStart?.(this.state.weekStartsOn);
        this.weekStartReceived = false;
        await this.save();
      } else {
        this.lastError =
          error instanceof TaskSyncCloudError && error.reason === "network"
            ? OFFLINE_MESSAGE
            : "Sync failed. Changes are saved here and will sync.";
        this.deps.log?.("task sync failed", error);
      }
    }
  }

  /**
   * Sends what is in the outbox now, periods first and memberships last, so a
   * row never goes up before the ones it points at. Each batch is saved as
   * done on its own: a failure or a crash resumes at the first unsent row.
   */
  private async push(token: string): Promise<void> {
    const state = await this.load();
    const waiting = (["periods", "tasks", "memberships"] as const).flatMap((kind) =>
      Object.keys(state.outbox[kind]).map((id) => ({ kind, id })),
    );
    for (let start = 0; start < waiting.length; start += TASK_SYNC_MAX_ROWS) {
      // Signed out meanwhile: the rest is not this account's to send.
      if (this.state !== state) return;
      await this.pushBatch(token, state, waiting.slice(start, start + TASK_SYNC_MAX_ROWS));
    }
  }

  private async pushBatch(
    token: string,
    state: TaskSyncPersistedState,
    rows: ReadonlyArray<{ kind: keyof TaskSyncPersistedState["outbox"]; id: string }>,
  ): Promise<void> {
    // Read now, not when the push began: an earlier batch may have replaced a
    // period id, and an edit may have replaced a row.
    const sent: TaskSyncPersistedState["outbox"] = { tasks: {}, periods: {}, memberships: {} };
    for (const { kind, id } of rows) {
      const record = state.outbox[kind][id];
      if (record !== undefined) sent[kind][id] = record;
    }
    const result = await this.requireClient().push(token, {
      periods: Object.values(sent.periods),
      tasks: Object.values(sent.tasks),
      memberships: Object.values(sent.memberships),
    });
    for (const remap of result.remaps?.periods ?? []) {
      // Another device created the same period first: adopt its id.
      const period = state.mirror.periods[remap.from];
      if (period !== undefined) {
        delete state.mirror.periods[remap.from];
        state.mirror.periods[remap.to] = { ...period, id: remap.to };
        // The cloud keeps the other device's row and drops this one's focus.
        if ((period.focus ?? "").trim().length > 0) {
          state.focusRetry = { ...state.focusRetry, [remap.to]: period.focus! };
        }
      }
      for (const membership of Object.values(state.mirror.memberships)) {
        if (membership.periodId === remap.from) {
          state.mirror.memberships[membership.id] = { ...membership, periodId: remap.to };
        }
      }
    }
    // Only what was sent leaves the outbox: a record queued during the push
    // (a local edit, a rollover) goes with the next one.
    for (const kind of ["tasks", "periods", "memberships"] as const) {
      for (const [id, record] of Object.entries(sent[kind])) {
        if (state.outbox[kind][id] === record) delete state.outbox[kind][id];
      }
    }
    // What stays may point at a period the cloud just replaced.
    for (const remap of result.remaps?.periods ?? []) {
      for (const [id, membership] of Object.entries(state.outbox.memberships)) {
        if (membership.periodId === remap.from) {
          state.outbox.memberships[id] = { ...membership, periodId: remap.to };
        }
      }
    }
    await this.save();
  }

  /** Pulls the cloud's changes; true when it queued a focus to put back (see `focusRetry`). */
  private async pull(token: string): Promise<boolean> {
    const state = await this.load();
    let unsaved = state.focusRetry !== undefined;
    const pulledPeriodIds = new Set<string>();
    for (let page = 0; page < PULL_PAGE_GUARD; page += 1) {
      const result = await this.requireClient().changes(token, state.cursor);
      for (const task of result.tasks) {
        if (staleReplay(state.mirror.tasks[task.id], task)) continue;
        state.mirror.tasks[task.id] = task;
      }
      for (const period of result.periods) {
        // A period remap adopts another device's row, even when its
        // focus predates our temporary copy. Protect pending edits only.
        if (
          state.outbox.periods[period.id] !== undefined &&
          staleReplay(state.mirror.periods[period.id], period)
        )
          continue;
        state.mirror.periods[period.id] = period;
        pulledPeriodIds.add(period.id);
      }
      for (const membership of result.memberships) {
        if (staleReplay(state.mirror.memberships[membership.id], membership)) continue;
        state.mirror.memberships[membership.id] = membership;
      }
      if (result.tasks.length + result.periods.length + result.memberships.length > 0) {
        this.markUnapplied(state);
        unsaved = true;
      }
      const weekStartsOn = result.settings?.weekStartsOn;
      if (typeof weekStartsOn === "number") {
        if (!this.weekStartReceived) {
          this.weekStartReceived = true;
          this.appliedSinceNotify = true;
        }
        if (weekStartsOn !== state.weekStartsOn) {
          state.weekStartsOn = weekStartsOn;
          unsaved = true;
          this.deps.onWeekStart?.(weekStartsOn);
        }
      }
      if (result.nextSince !== state.cursor) {
        state.cursor = result.nextSince;
        unsaved = true;
      }
      if (!result.hasMore) break;
    }
    const requeued = this.requeueLostFocus(state, pulledPeriodIds);
    if (unsaved) await this.save();
    if (state.applyPending === true) {
      try {
        await this.applyMirror();
      } catch (error) {
        // The records stay marked for the next sync. Finish the first merge
        // anyway: until then edits made here are not queued, and one cloud
        // record that never stores would hold back everything local.
        if (state.initialMergeDone !== true && this.state === state) {
          await this.uploadLocalOnly();
          await this.push(token);
        }
        throw error;
      }
      this.appliedSinceNotify = true;
    }
    return requeued;
  }

  /**
   * An intent set here on a week another device had already opened lands on
   * that device's period, and the cloud keeps its row, focus empty. Once the
   * row is pulled, write the focus back onto it so the intent is not read as
   * cleared. If the other device already has a focus, that one stands.
   */
  private requeueLostFocus(state: TaskSyncPersistedState, pulledPeriodIds: Set<string>): boolean {
    if (state.focusRetry === undefined) return false;
    let requeued = false;
    const at = this.now().toISOString();
    for (const [periodId, focus] of Object.entries(state.focusRetry)) {
      const row = state.mirror.periods[periodId];
      if (row !== undefined && !pulledPeriodIds.has(periodId)) continue;
      delete state.focusRetry[periodId];
      if (row === undefined || row.deletedAt !== null || (row.focus ?? "").trim().length > 0) {
        continue;
      }
      this.queuePeriod({ ...row, focus, revision: row.revision + 1, updatedAt: at });
      requeued = true;
    }
    if (Object.keys(state.focusRetry).length === 0) delete state.focusRetry;
    return requeued;
  }

  /**
   * Re-applies the saved mirror (cloud records plus edits still queued here)
   * without touching the network. A device that keeps its task list only in
   * the mirror calls this at launch so the list matches the outbox exactly,
   * even if the app was killed between saving an edit and caching the list.
   * Writes nothing.
   */
  async reapply(): Promise<boolean> {
    if (this.deps.client === null) return false;
    const state = await this.load();
    if (state.account === undefined) return false;
    await this.applyMirror();
    return true;
  }

  private markUnapplied(state: TaskSyncPersistedState): void {
    state.applyPending = true;
    this.unappliedChanges += 1;
  }

  /**
   * Every cloud record as Control Plane sees it, applied in one command.
   * Clears `applyPending` once that worked, unless rows arrived meanwhile.
   */
  private async applyMirror(): Promise<void> {
    const state = await this.load();
    const changes = this.unappliedChanges;
    const mirror = {
      tasks: Object.values(state.mirror.tasks),
      periods: Object.values(state.mirror.periods),
      memberships: Object.values(state.mirror.memberships),
    };
    const today = this.localDate();
    const tasks = controlPlaneTasksFromLucive(mirror, today);
    const live = new Set(tasks.map((task) => task.id as string));
    const removed = mirror.tasks.filter((task) => !live.has(task.id));
    const removedTaskIds = removed.map((task) => task.id);
    const removedTaskVersions = Object.fromEntries(
      removed.map((task) => [task.id, task.updatedAt]),
    );
    const intents = controlPlaneIntentsFromLucive(mirror);
    const removedIntents = mirror.periods
      .filter(
        (period) =>
          period.horizon !== "day" &&
          (period.deletedAt !== null || (period.focus ?? "").trim().length === 0),
      )
      .map((period) => ({ horizon: period.horizon as TaskHorizon, startsOn: period.startsOn }));
    await this.deps.apply({ tasks, removedTaskIds, removedTaskVersions, intents, removedIntents });
    if (changes === this.unappliedChanges) delete state.applyPending;
  }

  private localDate(): string {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(this.now());
  }

  /**
   * Moves the synced account's expired commitments (see planCommitmentRollover):
   * old memberships are tombstoned and new ones created on the current period,
   * found or created by its natural key. Task rows are never written. The
   * result reaches the event store through the same apply as pulled records,
   * so it is not pushed back as a task edit.
   */
  async rollExpiredCommitments(today: string): Promise<TaskSyncRolloverResult> {
    if (this.deps.client === null) return { state: "local" };
    const state = await this.load();
    if (state.account === undefined) return { state: "local" };
    if (state.initialMergeDone !== true || !this.weekStartReceived) return { state: "waiting" };
    const plan = planCommitmentRollover(
      {
        tasks: Object.values(state.mirror.tasks),
        periods: Object.values(state.mirror.periods),
        memberships: Object.values(state.mirror.memberships),
      },
      today,
      state.weekStartsOn,
    );
    const syncedTaskIds = new Set(Object.keys(state.mirror.tasks));
    if (plan.retire.length === 0 && plan.create.length === 0) {
      return { state: "done", syncedTaskIds, retired: 0, created: 0 };
    }
    const at = this.now().toISOString();
    for (const membership of plan.retire) {
      this.queueMembership({
        ...membership,
        revision: membership.revision + 1,
        updatedAt: at,
        deletedAt: at,
      });
    }
    for (const rolled of plan.create) {
      const period = this.periodFor(rolled.horizon, rolled.startsOn, rolled.endsOn, at);
      this.queueMembership({
        id: this.deps.newId(),
        periodId: period.id,
        taskId: rolled.taskId,
        role: "commitment",
        sortOrder: rolled.sortOrder,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        deletedAt: null,
      });
    }
    this.markUnapplied(state);
    await this.save();
    await this.applyMirror();
    return {
      state: "done",
      syncedTaskIds,
      retired: plan.retire.length,
      created: plan.create.length,
    };
  }

  /**
   * After the first pull: tasks that exist only here go up to the account.
   * Where the cloud has a record it wins, also when it could not be stored
   * here yet and the local list still shows an older one.
   */
  private async uploadLocalOnly(): Promise<void> {
    const state = await this.load();
    const local = await this.deps.readLocal();
    // Read before the tasks below add periods of their own.
    const unstoredPeriods = new Set(
      state.applyPending === true
        ? Object.values(state.mirror.periods).map((p) => `${p.horizon}:${p.startsOn}`)
        : [],
    );
    for (const task of local.tasks) {
      if (isProposedTask(task) || state.mirror.tasks[task.id] !== undefined) continue;
      await this.recordLocalTask(task, local.tasks, false);
    }
    for (const intent of local.intents) {
      if (unstoredPeriods.has(`${intent.horizon}:${intent.startsOn}`)) continue;
      await this.recordLocalIntent(intent.horizon, intent.startsOn, intent.text, false);
    }
    // Saved together with the queued uploads: edits made after a restart must
    // queue even if the first push never got an answer.
    state.initialMergeDone = true;
    await this.save();
  }

  /** Is the engine signed in and past its first merge, so edits should queue? */
  private async queuing(): Promise<boolean> {
    // A missing build key disables transport. An already merged account
    // still needs its edits recorded at edit time, including deletions.
    const state = await this.load();
    return state.account !== undefined && state.initialMergeDone === true;
  }

  /** A local edit to one task (null: deleted). Returns whether its mirror and outbox were saved. */
  async onLocalTask(taskId: string, task: Task | null): Promise<boolean> {
    if (!(await this.queuing())) return false;
    const state = await this.load();
    if (task === null) {
      const stored = state.mirror.tasks[taskId];
      if (stored === undefined) return false;
      const at = this.now().toISOString();
      this.queueTask({ ...stored, deletedAt: at, updatedAt: at });
      this.retireCommitments(taskId, at, null);
      await this.save();
      return true;
    }
    if (isProposedTask(task)) return false;
    const local = await this.deps.readLocal();
    await this.recordLocalTask(task, local.tasks, true);
    return true;
  }

  async onLocalIntent(horizon: TaskHorizon, startsOn: string, text: string | null): Promise<void> {
    if (!(await this.queuing())) return;
    await this.recordLocalIntent(horizon, startsOn, text, true);
  }

  private queueTask(wire: WireTaskWithSeq): void {
    const state = this.state!;
    state.mirror.tasks[wire.id] = wire;
    const { seq: _seq, ...outgoing } = wire;
    state.outbox.tasks[wire.id] = outgoing;
  }

  private queuePeriod(period: WirePeriodFull): void {
    const state = this.state!;
    state.mirror.periods[period.id] = period;
    state.outbox.periods[period.id] = { ...period };
  }

  private queueMembership(membership: WireMembershipFull): void {
    const state = this.state!;
    state.mirror.memberships[membership.id] = membership;
    state.outbox.memberships[membership.id] = { ...membership };
  }

  /** Tombstones a task's live commitments except the one to `keepPeriodId`. */
  private retireCommitments(taskId: string, at: string, keepPeriodId: string | null): void {
    for (const membership of Object.values(this.state!.mirror.memberships)) {
      if (
        membership.taskId !== taskId ||
        membership.role !== "commitment" ||
        membership.deletedAt !== null ||
        membership.periodId === keepPeriodId
      ) {
        continue;
      }
      this.queueMembership({
        ...membership,
        revision: membership.revision + 1,
        updatedAt: at,
        deletedAt: at,
      });
    }
  }

  private periodFor(horizon: TaskHorizon, startsOn: string, endsOn: string, at: string) {
    const state = this.state!;
    const existing = Object.values(state.mirror.periods).find(
      (period) =>
        period.horizon === horizon && period.startsOn === startsOn && period.deletedAt === null,
    );
    if (existing !== undefined) return existing;
    const created: WirePeriodFull = {
      id: this.deps.newId(),
      horizon,
      anchorDate: startsOn,
      startsOn,
      endsOn,
      title: null,
      focus: null,
      state: "open",
      revision: 1,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    };
    this.queuePeriod(created);
    return created;
  }

  /** A sort order between the task's neighbors in Control Plane's order. */
  private sortOrderFor(task: Task, all: ReadonlyArray<Task>): number {
    const state = this.state!;
    const ordered = (all.some((t) => t.id === task.id) ? [...all] : [...all, task])
      .filter((t) => t.status === "todo" || t.id === task.id)
      .sort(compareTaskOrder);
    const index = ordered.findIndex((t) => t.id === task.id);
    const orderOf = (t: Task | undefined) =>
      t === undefined ? undefined : state.mirror.tasks[t.id]?.sortOrder;
    const before = orderOf(ordered[index - 1]);
    const after = orderOf(ordered[index + 1]);
    const own = state.mirror.tasks[task.id]?.sortOrder;
    if (
      own !== undefined &&
      (before === undefined || own > before) &&
      (after === undefined || own < after)
    ) {
      return own;
    }
    if (before !== undefined && after !== undefined) return (before + after) / 2;
    if (before !== undefined) return before + 1;
    if (after !== undefined) return after - 1;
    return own ?? 0;
  }

  /**
   * Lucive's placement for the task's home. A dated Lucive commitment shows
   * here as its period, so while that period home is unchanged (its
   * commitment is still live) the stored day and reminder stay: only moving
   * the task elsewhere may clear them.
   */
  private placementKeepingDate(task: Task, stored: WireTaskWithSeq | undefined) {
    const placement = lucivePlacementOf(task.home);
    const home = task.home;
    if (home.kind !== "period" || stored === undefined || stored.scheduledDate === null) {
      return placement;
    }
    const state = this.state!;
    const unchanged = Object.values(state.mirror.memberships).some((membership) => {
      if (
        membership.taskId !== task.id ||
        membership.role !== "commitment" ||
        membership.deletedAt !== null
      ) {
        return false;
      }
      const period = state.mirror.periods[membership.periodId];
      return (
        period !== undefined &&
        period.deletedAt === null &&
        period.horizon === home.horizon &&
        period.startsOn === home.startsOn
      );
    });
    return unchanged
      ? {
          ...placement,
          scheduledDate: stored.scheduledDate,
          reminderTime: stored.reminderTime ?? null,
        }
      : placement;
  }

  private async recordLocalTask(
    task: Task,
    all: ReadonlyArray<Task>,
    persist: boolean,
  ): Promise<void> {
    const state = await this.load();
    const at = this.now().toISOString();
    const stored = state.mirror.tasks[task.id];
    const placement = this.placementKeepingDate(task, stored);
    let templateId: string | null = stored?.templateId ?? task.seriesId ?? null;
    const template = templateId === null ? undefined : state.mirror.tasks[templateId];

    // Repeat rules live on the series template.
    if (task.recurrence !== undefined && task.home.kind === "date") {
      if (template !== undefined && template.deletedAt === null) {
        if (!sameRecurrence(template.recurrence, task.recurrence)) {
          this.queueTask({
            ...template,
            recurrence: toWireRecurrence(task.recurrence),
            updatedAt: at,
          });
        }
      } else {
        const created: WireTaskWithSeq = {
          id: this.deps.newId(),
          title: task.title,
          notes: task.notes ?? null,
          status: "todo",
          scheduledDate: task.home.date,
          reminderTime: task.home.reminderTime ?? null,
          backlogHorizon: null,
          completedAt: null,
          sortOrder: 0,
          isTemplate: true,
          templateId: null,
          recurrence: toWireRecurrence(task.recurrence),
          entryRef: null,
          createdAt: at,
          updatedAt: at,
          deletedAt: null,
        };
        this.queueTask(created);
        templateId = created.id;
      }
    } else if (
      task.recurrence === undefined &&
      template !== undefined &&
      template.deletedAt === null &&
      task.status === "todo"
    ) {
      // Repeat turned off: the series ends; this occurrence stays as a plain task.
      this.queueTask({ ...template, deletedAt: at, updatedAt: at });
      templateId = null;
    }

    const wire: WireTaskWithSeq = {
      ...stored,
      id: task.id,
      title: task.title,
      notes: task.notes ?? null,
      status: task.status,
      scheduledDate: placement.scheduledDate,
      reminderTime: placement.reminderTime,
      backlogHorizon: placement.backlogHorizon,
      completedAt: task.status === "todo" ? null : (task.completedAt ?? at),
      sortOrder: this.sortOrderFor(task, all),
      isTemplate: false,
      templateId,
      recurrence: null,
      entryRef: stored?.entryRef ?? null,
      createdAt: stored?.createdAt ?? task.createdAt,
      updatedAt: at,
      deletedAt: null,
    };
    this.queueTask(wire);

    const commitment = placement.commitment;
    if (commitment !== null && task.home.kind === "period") {
      const period = this.periodFor(commitment.horizon, commitment.startsOn, task.home.endsOn, at);
      this.retireCommitments(task.id, at, period.id);
      const live = Object.values(state.mirror.memberships).find(
        (m) =>
          m.taskId === task.id &&
          m.periodId === period.id &&
          m.role === "commitment" &&
          m.deletedAt === null,
      );
      if (live === undefined) {
        this.queueMembership({
          id: this.deps.newId(),
          periodId: period.id,
          taskId: task.id,
          role: "commitment",
          sortOrder: wire.sortOrder,
          revision: 1,
          createdAt: at,
          updatedAt: at,
          deletedAt: null,
        });
      }
    } else {
      this.retireCommitments(task.id, at, null);
    }
    if (persist) await this.save();
  }

  private async recordLocalIntent(
    horizon: TaskHorizon,
    startsOn: string,
    text: string | null,
    persist: boolean,
  ): Promise<void> {
    await this.load();
    const at = this.now().toISOString();
    const endsOn = periodEnd(horizon, startsOn);
    const period = this.periodFor(horizon, startsOn, endsOn, at);
    const focus = text === null || text.trim().length === 0 ? null : text.trim();
    if ((period.focus ?? null) === focus) return;
    this.queuePeriod({ ...period, focus, revision: period.revision + 1, updatedAt: at });
    if (persist) await this.save();
  }
}

function periodEnd(horizon: TaskHorizon, startsOn: string): string {
  return horizon === "week" ? addTaskDays(startsOn, 6) : taskPeriodFor(horizon, startsOn).endsOn;
}

export type { TaskHome };
