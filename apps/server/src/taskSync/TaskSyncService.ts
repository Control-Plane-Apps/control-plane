// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - the sync engine is promise-based plain TypeScript; this adapter feeds it wall-clock time, a debounce timer and an atomic JSON state file.
/**
 * Task Sync on the server: wires the sync engine to the event store, the
 * secret store and a small state file, syncs on a timer and after local
 * edits, and answers the `taskSync.*` RPCs. Fork-owned.
 */
import {
  CommandId,
  TaskId,
  TaskSyncError,
  setTaskWeekStartsOn,
  type OrchestrationEvent,
  type TaskSyncStatus,
} from "@cp/contracts";
import { HostProcessPlatform } from "@cp/shared/hostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { listTaskIntents, listTasks } from "../persistence/ProjectionTasks.ts";
import { TASK_SYNC_UNCHANGED } from "../orchestration/taskDecider.ts";
import { forkParked } from "../serverActivation.ts";
import { makeTaskSyncCloudClient, TaskSyncCloudError } from "@cp/shared/taskSync/cloudClient";
import { readTaskSyncConfig } from "./config.ts";
import { refreshTaskAuthority, taskAuthorityStatus } from "../reach/taskAuthority.ts";
import {
  emptyTaskSyncState,
  TaskSyncEngine,
  type TaskSyncPersistedState,
  type TaskSyncRolloverResult,
} from "@cp/shared/taskSync/engine";

const TOKEN_SECRET = "task-sync-device-token";
const SYNC_COMMAND_PREFIX = "task-sync:";
const SYNC_INTERVAL = "60 seconds";
/**
 * While Settings or Tasks is open the status poll rechecks a "coming soon"
 * answer at most this often, so Task Sync switches on with no new build.
 */
const OPEN_AVAILABILITY_RECHECK_MS = 60_000;
const LOCAL_EDIT_DEBOUNCE_MS = 1500;

export class TaskSyncService extends Context.Service<
  TaskSyncService,
  {
    readonly status: Effect.Effect<TaskSyncStatus, TaskSyncError>;
    readonly requestCode: (email: string) => Effect.Effect<void, TaskSyncError>;
    readonly verify: (email: string, code: string) => Effect.Effect<TaskSyncStatus, TaskSyncError>;
    readonly signOut: Effect.Effect<TaskSyncStatus, TaskSyncError>;
    readonly checkoutUrl: Effect.Effect<{ url: string }, TaskSyncError>;
    readonly portalUrl: Effect.Effect<{ url: string }, TaskSyncError>;
    readonly syncNow: Effect.Effect<TaskSyncStatus, TaskSyncError>;
    /**
     * A key for the account this server holds the synced task list for (a
     * hash, never the address), or null: signed out, sync off, first merge not
     * done, subscription inactive.
     */
    readonly syncedAccountKey: Effect.Effect<string | null>;
    /** Ids of the tasks kept in step with the synced account; empty when sync is off. */
    readonly syncedTaskIds: Effect.Effect<ReadonlySet<string>>;
    /** Local pre-launch preview of Task Sync for this install (see setPreview on the engine). */
    readonly setPreview: (enabled: boolean) => Effect.Effect<TaskSyncStatus, TaskSyncError>;
    /** Pulls (after any sync in flight) before this server's first roll as authority. */
    readonly syncBeforeRoll: Effect.Effect<void>;
    /** Rolls the synced account's expired commitments (see the engine). */
    readonly rollExpiredCommitments: (today: string) => Effect.Effect<TaskSyncRolloverResult>;
    /** Emits after a sync applied pulled records or first heard the week start. */
    readonly applied: Stream.Stream<void>;
  }
>()("t3/taskSync/TaskSyncService") {}

/** Same account on two servers, same key; the address itself never leaves this server. */
export function taskSyncAccountKey(email: string): string {
  return NodeCrypto.createHash("sha256")
    .update(`cplane-task-sync:${email.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 24);
}

/** The status with this server's place among linked servers, for Settings. */
function withAuthority(status: TaskSyncStatus): TaskSyncStatus {
  const authority = taskAuthorityStatus(Date.now());
  return authority === null ? status : { ...status, authority };
}

/** This server's tasks and intents, as the command read model lists them. */
export const readLocalTasks = (sql: SqlClient.SqlClient) =>
  Effect.all({ tasks: listTasks(sql), intents: listTaskIntents(sql) });

/**
 * The engine's saved state. Saves run one after another and each writes the
 * state as it is when its turn comes, so the file always ends on the newest
 * one. A failed save rejects for its own caller only.
 */
export function makeTaskSyncStateFile(statePath: string) {
  let lastSave: Promise<void> = Promise.resolve();
  const write = async (state: TaskSyncPersistedState) => {
    await NodeFSP.mkdir(NodePath.dirname(statePath), { recursive: true, mode: 0o700 });
    const temporary = `${statePath}.${process.pid}.tmp`;
    await NodeFSP.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await NodeFSP.rename(temporary, statePath);
  };
  return {
    load: async (): Promise<TaskSyncPersistedState> => {
      try {
        const parsed = JSON.parse(
          await NodeFSP.readFile(statePath, "utf8"),
        ) as TaskSyncPersistedState;
        return parsed.version === 1 ? parsed : emptyTaskSyncState();
      } catch {
        return emptyTaskSyncState();
      }
    },
    save: (state: TaskSyncPersistedState): Promise<void> => {
      const saved = lastSave.then(() => write(state));
      lastSave = saved.catch(() => undefined);
      return saved;
    },
  };
}

function toTaskSyncError(error: unknown): TaskSyncError {
  if (error instanceof TaskSyncCloudError) return new TaskSyncError({ reason: error.reason });
  return new TaskSyncError({ reason: "server" });
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const orchestration = yield* OrchestrationEngineService;
  const hostPlatform = yield* HostProcessPlatform;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  // Only "something changed" matters, so one pending signal is enough.
  const appliedSignals = yield* PubSub.sliding<void>(1);

  const stateFile = makeTaskSyncStateFile(
    NodePath.join(config.stateDir, "task-sync", "state.json"),
  );
  const syncConfig = readTaskSyncConfig();
  const client =
    syncConfig === null
      ? null
      : makeTaskSyncCloudClient(syncConfig, undefined, undefined, {
          platform:
            hostPlatform === "win32" ? "windows" : hostPlatform === "linux" ? "linux" : "macos",
          returnTo: "desktop",
        });

  const engine = new TaskSyncEngine({
    client,
    deviceName: `Control Plane on ${NodeOS.hostname().replace(/\.local$/, "")}`.slice(0, 80),
    now: () => new Date(Date.now()),
    newId: () => NodeCrypto.randomUUID(),
    onWeekStart: setTaskWeekStartsOn,
    onApplied: () => {
      PubSub.publishUnsafe(appliedSignals, undefined);
    },
    log: (message, detail) =>
      void runPromise(Effect.logWarning(message, { detail: String(detail) })),
    loadState: stateFile.load,
    saveState: stateFile.save,
    getToken: () =>
      runPromise(
        secrets.get(TOKEN_SECRET).pipe(
          Effect.map((value) =>
            Option.isSome(value) ? new TextDecoder().decode(value.value) : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      ),
    setToken: (token) =>
      runPromise(
        token === null
          ? secrets.remove(TOKEN_SECRET).pipe(Effect.ignore)
          : secrets.set(TOKEN_SECRET, new TextEncoder().encode(token)).pipe(Effect.orDie),
      ),
    readLocal: () => runPromise(readLocalTasks(sql).pipe(Effect.orDie)),
    apply: async (changes) => {
      // The projection drops deleted tasks. Recover their version from
      // the event stream, including edits made by older offline builds.
      const heads = await runPromise(sql<{
        id: string;
        updated: string | null;
        occurred: string | null;
      }>`
        SELECT e.stream_id AS id, json_extract(e.payload_json, '$.task.updatedAt') AS updated,
               CASE WHEN e.command_id LIKE 'task-sync:%' THEN NULL ELSE e.occurred_at END AS occurred
        FROM orchestration_events e
        JOIN (
          SELECT MAX(sequence) AS head FROM orchestration_events
          WHERE aggregate_kind = 'task' AND event_type = 'task.updated' GROUP BY stream_id
        ) latest ON e.sequence = latest.head
      `);
      const localVersions = Object.fromEntries(
        heads.map(({ id, updated, occurred }) => [
          id,
          { updated, deleted: updated === null ? occurred : null },
        ]),
      );
      await runPromise(
        orchestration
          .dispatch({
            type: "task.sync.apply",
            commandId: CommandId.make(`${SYNC_COMMAND_PREFIX}${NodeCrypto.randomUUID()}`),
            tasks: changes.tasks,
            localVersions,
            removedTaskVersions: changes.removedTaskVersions,
            removedTaskIds: changes.removedTaskIds.map((id) => TaskId.make(id)),
            intents: changes.intents,
            removedIntents: changes.removedIntents,
            createdAt: new Date(Date.now()).toISOString(),
          })
          // Any other refusal or failure means the records were not stored:
          // the sync fails and the engine applies them again.
          .pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "OrchestrationCommandInvariantError" &&
                error.detail === TASK_SYNC_UNCHANGED,
              () => Effect.void,
            ),
          ),
      );
    },
  });

  // Pre-launch preview, for buying the first subscription before Task Sync is
  // switched on for everyone: CPLANE_TASK_SYNC_PREVIEW=1, or the hidden
  // Settings toggle, which leaves a marker file next to the sync state.
  const previewPath = NodePath.join(config.stateDir, "task-sync", "preview");
  const previewFromEnv = process.env.CPLANE_TASK_SYNC_PREVIEW?.trim() === "1";
  const previewFromFile = yield* Effect.promise(() =>
    NodeFSP.access(previewPath).then(
      () => true,
      () => false,
    ),
  );
  engine.setPreview(previewFromEnv || previewFromFile);
  // Read the saved account week start now, so intent tools and rollover use it
  // from the first call instead of waiting for the first status poll or sync.
  yield* Effect.promise(() => engine.status()).pipe(Effect.catchCause(() => Effect.void));

  let debounce: ReturnType<typeof setTimeout> | null = null;
  const scheduleSync = () => {
    if (client === null) return;
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void engine.sync();
    }, LOCAL_EDIT_DEBOUNCE_MS);
  };

  const onEvent = (event: OrchestrationEvent) =>
    Effect.promise(async () => {
      if (event.commandId?.startsWith(SYNC_COMMAND_PREFIX) === true) return;
      if (event.type === "task.updated") {
        await engine.onLocalTask(event.payload.taskId, event.payload.task);
        scheduleSync();
      } else if (event.type === "task.intent-updated") {
        await engine.onLocalIntent(
          event.payload.horizon,
          event.payload.startsOn,
          event.payload.intent?.text ?? null,
        );
        scheduleSync();
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("task sync could not queue a local edit", {
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const events = yield* orchestration.subscribeDomainEvents;
  yield* forkParked(Stream.runForEach(events, onEvent));
  if (client !== null) {
    yield* forkParked(
      Effect.promise(() => engine.sync()).pipe(
        Effect.repeat(Schedule.spaced(SYNC_INTERVAL)),
        Effect.asVoid,
      ),
    );
  }

  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: toTaskSyncError });

  // Who holds the task list depends on which servers are signed in, so a
  // sign-in or sign-out here re-asks linked machines at once.
  const afterAccountChange = <E, R>(effect: Effect.Effect<TaskSyncStatus, E, R>) =>
    effect.pipe(
      Effect.tap(() => refreshTaskAuthority),
      Effect.map(withAuthority),
    );

  return {
    status: attempt(async () => {
      const current = await engine.status();
      if (current.state !== "coming-soon") return current;
      await engine.refreshAvailability(OPEN_AVAILABILITY_RECHECK_MS);
      return engine.status();
    }).pipe(Effect.map(withAuthority)),
    requestCode: (email) => attempt(() => engine.requestCode(email)),
    verify: (email, code) => afterAccountChange(attempt(() => engine.verify(email, code))),
    signOut: afterAccountChange(attempt(() => engine.signOut())),
    syncBeforeRoll: Effect.promise(() => engine.syncFresh()).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("task sync pull before rollover failed", { cause: Cause.pretty(cause) }),
      ),
    ),
    syncedAccountKey: Effect.promise(() => engine.syncedAccount()).pipe(
      Effect.map((email) => (email === null ? null : taskSyncAccountKey(email))),
      Effect.catchCause(() => Effect.succeed(null)),
    ),
    checkoutUrl: attempt(async () => ({ url: await engine.checkoutUrl() })),
    portalUrl: attempt(async () => ({ url: await engine.portalUrl() })),
    setPreview: (enabled) =>
      attempt(async () => {
        if (enabled) {
          await NodeFSP.mkdir(NodePath.dirname(previewPath), { recursive: true, mode: 0o700 });
          await NodeFSP.writeFile(previewPath, "1\n", { mode: 0o600 });
        } else {
          await NodeFSP.rm(previewPath, { force: true });
        }
        engine.setPreview(enabled || previewFromEnv);
        await engine.refreshAvailability(0);
        return engine.status();
      }).pipe(Effect.map(withAuthority)),
    syncedTaskIds: Effect.promise(() => engine.syncedTaskIds()).pipe(
      Effect.catchCause(() => Effect.succeed(new Set<string>())),
    ),
    rollExpiredCommitments: (today) =>
      Effect.promise(() => engine.rollExpiredCommitments(today)).pipe(
        // Unknown state: move nothing this time.
        Effect.catchCause((cause) =>
          Effect.logWarning("task sync rollover failed", { cause: Cause.pretty(cause) }).pipe(
            Effect.as<TaskSyncRolloverResult>({ state: "waiting" }),
          ),
        ),
      ),
    applied: Stream.fromPubSub(appliedSignals),
    syncNow: attempt(async () => {
      if (!(await engine.refreshAvailability(0))) return engine.status();
      await engine.refreshSubscription().catch(() => undefined);
      await engine.sync();
      return engine.status();
    }).pipe(Effect.map(withAuthority)),
  } satisfies TaskSyncService["Service"];
});

export const layer = Layer.effect(TaskSyncService, make).pipe(
  Layer.provide(ServerSecretStore.layer),
);

const unavailable = Effect.fail(new TaskSyncError({ reason: "unavailable" }));

/** Task Sync switched off (tests, and builds without a client key). */
export const layerUnavailable = Layer.succeed(TaskSyncService, {
  status: Effect.succeed({ state: "unavailable" as const, pendingChanges: 0, weekStartsOn: 1 }),
  requestCode: () => unavailable,
  verify: () => unavailable,
  signOut: unavailable,
  checkoutUrl: unavailable,
  portalUrl: unavailable,
  syncNow: unavailable,
  setPreview: () => unavailable,
  syncedAccountKey: Effect.succeed(null),
  syncBeforeRoll: Effect.void,
  syncedTaskIds: Effect.succeed(new Set<string>()),
  rollExpiredCommitments: () => Effect.succeed({ state: "local" as const }),
  applied: Stream.empty,
});
