import {
  setTaskWeekStartsOn,
  TaskSyncError,
  type Task,
  type TaskDeleteScope,
  type TaskHorizon,
  type TaskId,
  type TaskIntent,
  type TaskPatch,
  type TaskSyncStatus,
} from "@t3tools/contracts";
import {
  makeTaskSyncCloudClient,
  TaskSyncCloudError,
  type TaskSyncConfig,
} from "@t3tools/shared/taskSync/cloudClient";
import {
  emptyTaskSyncState,
  TaskSyncEngine,
  type TaskSyncApply,
  type TaskSyncPersistedState,
} from "@t3tools/shared/taskSync/engine";
import {
  createLocalTask,
  deleteLocalTask,
  patchLocalTask,
  type LocalTaskInput,
} from "@t3tools/shared/taskSync/localTasks";
import Constants from "expo-constants";
import * as ExpoCrypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { AppState, Platform } from "react-native";

import { writeFileAtomicallySync } from "../../lib/atomic-file";
import { uuidv4 } from "../../lib/uuid";

// Fork-owned. The phone's own copy of the task list, synced straight with the
// Control Plane account's cloud task store. Signed in, it is the phone's one
// source of truth for tasks and intents, Mac or no Mac (taskSource.ts). Same
// engine as the Mac (packages/shared/src/taskSync): edits queue in its outbox
// (state.json) and sync on launch, foreground, pull to refresh and a timer.
// Links, proposals and hand-offs stay Mac-only: they arrive through the Mac.
//
// The phone never runs commitment rollover or any other automatic task write:
// only the Mac (the task authority) does, so two devices never both roll the
// same commitment into new-UUID memberships. Everything here is a user edit.

const TOKEN_KEY = "cplane-task-sync-device-token";
const SYNC_INTERVAL_MS = 60_000;
const EDIT_DEBOUNCE_MS = 1_000;
/** Opening Settings or Tasks rechecks a "coming soon" answer at most this often. */
const OPEN_RECHECK_MS = 60_000;

export interface CloudTaskSnapshot {
  readonly tasks: ReadonlyArray<Task>;
  readonly intents: ReadonlyArray<TaskIntent>;
  readonly status: TaskSyncStatus | null;
  /**
   * The saved sync state has a signed-in account. Read synchronously at
   * launch, so Tasks pick the phone's copy before the engine has answered.
   */
  readonly savedAccount: boolean;
}

function readConfig(): TaskSyncConfig | null {
  const extra = Constants.expoConfig?.extra?.taskSync as
    | { url?: unknown; keyId?: unknown; secret?: unknown }
    | undefined;
  const keyId = typeof extra?.keyId === "string" ? extra.keyId.trim() : "";
  const secret = typeof extra?.secret === "string" ? extra.secret.trim() : "";
  const url = typeof extra?.url === "string" && extra.url.trim() ? extra.url.trim() : "";
  if (keyId.length === 0 || !/^[0-9a-f]{64}$/i.test(secret)) return null;
  return { baseUrl: (url || "https://mcp.lucive.app").replace(/\/+$/, ""), keyId, secret };
}

function dataDir(): InstanceType<typeof Directory> {
  return new Directory(Paths.document, "task-sync");
}

function readJson<T>(name: string): T | null {
  try {
    const file = new File(dataDir(), name);
    return file.exists ? (JSON.parse(file.textSync()) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(name: string, value: unknown): void {
  writeFileAtomicallySync(File, new File(dataDir(), name), JSON.stringify(value));
}

const intentKey = (intent: Pick<TaskIntent, "horizon" | "startsOn">) =>
  `${intent.horizon}:${intent.startsOn}`;

/** User copy for a failed cloud call, without naming the backing service. */
export function cloudErrorMessage(error: unknown): string {
  return error instanceof TaskSyncCloudError
    ? new TaskSyncError({ reason: error.reason }).message
    : "Something went wrong. Try again.";
}

class CloudTaskStore {
  private snapshot: CloudTaskSnapshot = {
    tasks: [],
    intents: [],
    status: null,
    savedAccount: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly engine: TaskSyncEngine;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly creating = new Map<TaskId, Promise<void>>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor() {
    const config = readConfig();
    const cached = readJson<{ tasks: Task[]; intents: TaskIntent[] }>("tasks.json");
    const persisted = readJson<TaskSyncPersistedState>("state.json");
    const savedAccount = config !== null && persisted?.account !== undefined;
    this.snapshot = {
      tasks: cached?.tasks ?? [],
      intents: cached?.intents ?? [],
      status: null,
      savedAccount,
    };
    // Weeks follow the account's week start from the first render, before the
    // engine has loaded; the engine keeps it current from then on.
    if (persisted !== null && typeof persisted.weekStartsOn === "number") {
      setTaskWeekStartsOn(persisted.weekStartsOn);
    }
    this.engine = new TaskSyncEngine({
      client:
        config === null
          ? null
          : makeTaskSyncCloudClient(config, (input, init) => fetch(input, init), Date.now, {
              platform: "ios",
              returnTo: "mobile",
              randomBytes: (length) => ExpoCrypto.getRandomBytes(length),
            }),
      loadState: async () => readJson<TaskSyncPersistedState>("state.json") ?? emptyTaskSyncState(),
      saveState: async (state) => writeJson("state.json", state),
      getToken: () => SecureStore.getItemAsync(TOKEN_KEY),
      setToken: async (token) => {
        if (token === null) await SecureStore.deleteItemAsync(TOKEN_KEY);
        else await SecureStore.setItemAsync(TOKEN_KEY, token);
      },
      apply: async (changes) => this.applyChanges(changes),
      readLocal: async () => ({ tasks: this.snapshot.tasks, intents: this.snapshot.intents }),
      deviceName:
        Platform.OS === "ios" && Platform.isPad
          ? "Control Plane on iPad"
          : "Control Plane on iPhone",
      now: () => new Date(),
      newId: () => uuidv4(),
      onWeekStart: setTaskWeekStartsOn,
    });
  }

  getSnapshot = (): CloudTaskSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.start();
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Whether the phone's copy has this task. */
  has = (taskId: TaskId): boolean => this.snapshot.tasks.some((task) => task.id === taskId);

  private emit(next: Partial<CloudTaskSnapshot>, cache = true): void {
    this.snapshot = { ...this.snapshot, ...next };
    if (cache && (next.tasks !== undefined || next.intents !== undefined)) this.cacheList();
    for (const listener of this.listeners) listener();
  }

  private cacheList(): void {
    try {
      writeJson("tasks.json", { tasks: this.snapshot.tasks, intents: this.snapshot.intents });
    } catch {
      // The authoritative mirror and outbox can rebuild this cache.
    }
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    // App start: rebuild the list from the saved mirror and outbox (no
    // network), so an edit saved just before the app was killed shows even if
    // the list cache missed it. Then ask whether Task Sync is on, and sync.
    void this.engine
      .reapply()
      .catch(() => false)
      .then(() => this.recheck(0))
      .catch(() => undefined);
    this.interval = setInterval(() => {
      if (AppState.currentState === "active") void this.syncNow();
    }, SYNC_INTERVAL_MS);
    AppState.addEventListener("change", (state) => {
      if (state === "active") void this.recheck(OPEN_RECHECK_MS);
    });
  }

  /**
   * Re-asks the service whether Task Sync is on (unless the last answer is
   * younger than `maxAgeMs`), then syncs if it is. Settings and Tasks call
   * this when they open, so Task Sync switches on with no new build.
   */
  async recheck(maxAgeMs = OPEN_RECHECK_MS): Promise<TaskSyncStatus> {
    await this.engine.refreshAvailability(maxAgeMs);
    return this.syncNow();
  }

  private async refreshStatus(): Promise<TaskSyncStatus> {
    const status = await this.engine.status();
    const signedIn =
      status.state !== "signed-out" &&
      status.state !== "unavailable" &&
      status.state !== "coming-soon";
    this.emit({ status, savedAccount: signedIn });
    return status;
  }

  private applyChanges(changes: TaskSyncApply): void {
    const removed = new Set(changes.removedTaskIds);
    const byId = new Map(this.snapshot.tasks.map((task) => [task.id as string, task]));
    for (const id of removed) byId.delete(id);
    for (const task of changes.tasks) byId.set(task.id, task);
    const intents = new Map(this.snapshot.intents.map((intent) => [intentKey(intent), intent]));
    for (const gone of changes.removedIntents) intents.delete(intentKey(gone));
    for (const intent of changes.intents) intents.set(intentKey(intent), intent);
    this.emit({ tasks: [...byId.values()], intents: [...intents.values()] });
  }

  /** Push the outbox and pull, now. Pull to refresh and the Mac-only actions call this. */
  async syncNow(): Promise<TaskSyncStatus> {
    await this.engine.sync();
    return this.refreshStatus();
  }

  private scheduleSync(): void {
    if (this.editTimer !== null) clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => {
      this.editTimer = null;
      void this.syncNow();
    }, EDIT_DEBOUNCE_MS);
  }

  async requestCode(email: string): Promise<void> {
    await this.engine.requestCode(email);
  }

  async verify(email: string, code: string): Promise<TaskSyncStatus> {
    // The account's list replaces whatever this phone cached before.
    this.emit({ tasks: [], intents: [] });
    await this.engine.verify(email, code);
    return this.refreshStatus();
  }

  async signOut(): Promise<TaskSyncStatus> {
    await this.engine.signOut();
    this.emit({ tasks: [], intents: [] });
    return this.refreshStatus();
  }

  /**
   * Shows the edit at once, saves it to the engine's outbox (state.json),
   * then caches the list. The outbox is written first: if the app dies in
   * between, launch rebuilds the list from it (reapply), so the edit is
   * neither lost nor left unsynced. The same task id goes up however many
   * times it is retried, so nothing duplicates.
   */
  private async commit(
    writes: ReadonlyArray<{ readonly id: TaskId; readonly task: Task | null }>,
  ): Promise<void> {
    const byId = new Map(this.snapshot.tasks.map((task) => [task.id as string, task]));
    for (const write of writes) {
      if (write.task === null) byId.delete(write.id);
      else byId.set(write.id, write.task);
    }
    this.emit({ tasks: [...byId.values()] }, false);
    try {
      for (const write of writes) await this.engine.onLocalTask(write.id, write.task);
    } finally {
      this.cacheList();
    }
    this.scheduleSync();
  }

  private async write(tasks: ReadonlyArray<Task>): Promise<void> {
    await this.commit(tasks.map((task) => ({ id: task.id, task })));
  }

  async create(input: LocalTaskInput): Promise<void> {
    const pending = this.creating.get(input.id);
    if (pending) return pending;
    if (this.has(input.id)) return;
    const task = createLocalTask(input, new Date().toISOString());
    const persist = async () => {
      // Publish the new ID only after it is recoverable. A simultaneous Add must
      // not acknowledge the board while the phone is still writing its outbox.
      const queued = await this.engine.onLocalTask(task.id, task);
      if (!this.has(task.id)) {
        const tasks = [...this.snapshot.tasks, task];
        if (!queued) {
          // Before the first cloud merge the list is the only durable copy.
          writeJson("tasks.json", { tasks, intents: this.snapshot.intents });
        }
        this.emit({ tasks }, queued);
      }
      this.scheduleSync();
    };
    const write = persist().finally(() => this.creating.delete(input.id));
    this.creating.set(input.id, write);
    return write;
  }

  async patch(taskId: TaskId, patch: TaskPatch): Promise<boolean> {
    const stored = this.snapshot.tasks.find((task) => task.id === taskId);
    if (stored === undefined) return false;
    await this.write(
      patchLocalTask(stored, patch, new Date().toISOString(), () => uuidv4() as TaskId),
    );
    return true;
  }

  async delete(taskId: TaskId, scope?: TaskDeleteScope): Promise<void> {
    const stored = this.snapshot.tasks.find((task) => task.id === taskId);
    const writes =
      stored === undefined
        ? [{ id: taskId, task: null }]
        : deleteLocalTask(stored, scope, new Date().toISOString(), () => uuidv4() as TaskId);
    await this.commit(writes);
  }

  async setIntent(horizon: TaskHorizon, startsOn: string, text: string): Promise<void> {
    const key = `${horizon}:${startsOn}`;
    const others = this.snapshot.intents.filter((intent) => intentKey(intent) !== key);
    const existing = this.snapshot.intents.find((intent) => intentKey(intent) === key);
    const trimmed = text.trim();
    const intents =
      trimmed.length === 0 || existing === undefined
        ? trimmed.length === 0
          ? others
          : [
              ...others,
              {
                horizon,
                startsOn,
                text: trimmed,
                updatedAt: new Date().toISOString(),
              } as TaskIntent,
            ]
        : [...others, { ...existing, text: trimmed, updatedAt: new Date().toISOString() }];
    this.emit({ intents }, false);
    try {
      await this.engine.onLocalIntent(horizon, startsOn, trimmed.length === 0 ? null : trimmed);
    } finally {
      this.cacheList();
    }
    this.scheduleSync();
  }
}

let store: CloudTaskStore | null = null;

export function cloudTaskStore(): CloudTaskStore {
  store ??= new CloudTaskStore();
  return store;
}

export type { CloudTaskStore };
