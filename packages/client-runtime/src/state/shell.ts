import {
  ORCHESTRATION_WS_METHODS,
  type EnvironmentId,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamItem,
  type ServerConfig,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { connectionProjectionPhase } from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { expectedFailureRetryDelay, subscribeDynamic } from "../rpc/client.ts";
import { ShellSnapshotLoader } from "./shellSnapshotHttp.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";

export type EnvironmentShellStatus = "empty" | "cached" | "synchronizing" | "live";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationShellSnapshot>;
  readonly status: EnvironmentShellStatus;
  readonly error: Option.Option<string>;
}

const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "empty",
  error: Option.none(),
};

/**
 * True until an environment's shell state first emits, i.e. while its cached
 * shell is still being read. The state atoms start from this exact object and
 * every emitted state is a new one.
 */
export function isPendingEnvironmentShellState(state: EnvironmentShellState): boolean {
  return state === EMPTY_SHELL_STATE;
}

/** The state an environment reports before its cached shell has been read. */
export const PENDING_ENVIRONMENT_SHELL_STATE: EnvironmentShellState = EMPTY_SHELL_STATE;

function shellStatusForSnapshot(
  snapshot: Option.Option<OrchestrationShellSnapshot>,
): EnvironmentShellStatus {
  return Option.isSome(snapshot) ? "cached" : "empty";
}

interface StagedShellCatchUp {
  readonly snapshot: OrchestrationShellSnapshot;
  readonly synchronizedSnapshot: boolean;
}

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = "Could not synchronize environment data.";

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* () {
  const supervisor = yield* EnvironmentSupervisor;
  const cache = yield* EnvironmentCacheStore;
  const snapshotLoader = yield* ShellSnapshotLoader;
  const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
  const environmentId = supervisor.target.environmentId;
  const cachedSnapshot = yield* cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<OrchestrationShellSnapshot>()),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    snapshot: cachedSnapshot,
    status: shellStatusForSnapshot(cachedSnapshot),
    error: Option.none(),
  });
  const awaitingCompletion = yield* Ref.make(false);
  const resetShell = yield* Queue.sliding<void>(1);
  let needsSnapshot = false;
  // While awaitingCompletion is true (before the server sends the terminal
  // `synchronized` marker), stage catch-up snapshots/events in memory without
  // publishing intermediate SubscriptionRef updates to UI subscribers.
  const stagedCatchUp = yield* Ref.make<StagedShellCatchUp | null>(null);
  const applyLock = yield* Semaphore.make(1);
  // Set once this process holds shell data the server vouched for: a snapshot
  // it sent, or a resume it confirmed with the completion marker. From then on
  // the in-memory cursor is as good as the live stream that produced it.
  const hasSynchronizedSnapshot = yield* Ref.make(false);
  const persistence = yield* Queue.sliding<OrchestrationShellSnapshot>(1);

  const persist = Effect.fn("EnvironmentShellState.persist")(function* (
    snapshot: OrchestrationShellSnapshot,
  ) {
    yield* cache.saveShell(environmentId, snapshot).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist environment shell cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
  });

  yield* Stream.fromQueue(persistence).pipe(
    Stream.debounce("500 millis"),
    Stream.runForEach(persist),
    Effect.forkScoped,
  );

  const flushStagedLocked = Effect.fn("EnvironmentShellState.flushStagedLocked")(
    function* (options: {
      readonly mode: "disconnected" | "error" | "synchronizing";
      readonly error?: string;
    }) {
      const staged = yield* Ref.get(stagedCatchUp);
      yield* Ref.set(stagedCatchUp, null);
      yield* Ref.set(awaitingCompletion, false);
      if (staged !== null && staged.synchronizedSnapshot) {
        yield* Ref.set(hasSynchronizedSnapshot, true);
      }
      const initial = yield* SubscriptionRef.get(state);
      const nextSnapshot = staged !== null ? Option.some(staged.snapshot) : initial.snapshot;
      if (options.mode === "synchronizing") {
        if (staged !== null && nextSnapshot !== initial.snapshot) {
          yield* SubscriptionRef.set(state, {
            ...initial,
            snapshot: nextSnapshot,
          });
          yield* Queue.offer(persistence, staged.snapshot);
        }
        return;
      }
      if (options.mode === "disconnected") {
        yield* SubscriptionRef.update(state, (current) => {
          const snapshot = staged !== null ? Option.some(staged.snapshot) : current.snapshot;
          return {
            ...current,
            snapshot,
            status: shellStatusForSnapshot(snapshot),
          };
        });
      } else {
        yield* SubscriptionRef.update(state, (current) => {
          const snapshot = staged !== null ? Option.some(staged.snapshot) : current.snapshot;
          return {
            ...current,
            snapshot,
            status: shellStatusForSnapshot(snapshot),
            error: Option.some(options.error!),
          };
        });
      }
      if (staged !== null && nextSnapshot !== initial.snapshot) {
        yield* Queue.offer(persistence, staged.snapshot);
      }
    },
  );

  const setDisconnected = applyLock.withPermits(1)(flushStagedLocked({ mode: "disconnected" }));
  const setSynchronizing = SubscriptionRef.update(state, (current) => ({
    ...current,
    status: "synchronizing" as const,
    error: Option.none(),
  }));
  const setReady = SubscriptionRef.update(state, (current) =>
    current.status === "live"
      ? current
      : {
          ...current,
          status: "synchronizing" as const,
          error: Option.none(),
        },
  );
  const setStreamError = (error: unknown) =>
    Effect.logWarning("Could not synchronize the environment shell.").pipe(
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        applyLock.withPermits(1)(
          flushStagedLocked({
            mode: "error",
            error: SHELL_SYNCHRONIZATION_ERROR_MESSAGE,
          }),
        ),
      ),
    );

  // Stage catch-up batches in memory while awaitingCompletion is true, then
  // commit the final caught-up snapshot + `live` status in one atomic
  // SubscriptionRef write when `synchronized` arrives. Live batches also apply
  // with one state write per transport chunk.
  const applyItems = Effect.fn("EnvironmentShellState.applyItems")(function* (
    items: ReadonlyArray<OrchestrationShellStreamItem>,
  ) {
    yield* applyLock.withPermits(1)(
      Effect.gen(function* () {
        const initial = yield* SubscriptionRef.get(state);
        const existingStaged = yield* Ref.get(stagedCatchUp);
        let waiting = yield* Ref.get(awaitingCompletion);
        let workingSnapshot: Option.Option<OrchestrationShellSnapshot> =
          existingStaged !== null ? Option.some(existingStaged.snapshot) : initial.snapshot;
        let synchronizedSnapshot = existingStaged?.synchronizedSnapshot ?? false;
        let sawSynchronized = false;

        for (const item of items) {
          if (needsSnapshot && item.kind !== "snapshot") continue;
          if (item.kind === "snapshot") needsSnapshot = false;
          if (item.kind === "synchronized") {
            waiting = false;
            sawSynchronized = true;
            synchronizedSnapshot ||= Option.isSome(workingSnapshot);
            continue;
          }
          const nextSnapshot =
            item.kind === "snapshot"
              ? item.snapshot
              : Option.match(workingSnapshot, {
                  onNone: () => null,
                  onSome: (snapshot) =>
                    item.sequence > snapshot.snapshotSequence
                      ? applyShellStreamEvent(snapshot, item)
                      : snapshot,
                });
          // An unapplied newer patch means the local base is missing or
          // inconsistent. Switch the existing subscription to a fresh snapshot.
          if (
            item.kind === "project-status-changed" &&
            (!nextSnapshot || nextSnapshot.snapshotSequence < item.sequence)
          ) {
            needsSnapshot = true;
            yield* Ref.set(stagedCatchUp, null);
            yield* Queue.offer(resetShell, undefined);
            return;
          }
          if (nextSnapshot === null) continue;
          synchronizedSnapshot ||= item.kind === "snapshot";
          workingSnapshot = Option.some(nextSnapshot);
        }

        yield* Ref.set(awaitingCompletion, waiting);
        if (waiting) {
          if (
            Option.isSome(workingSnapshot) &&
            (existingStaged !== null ||
              workingSnapshot !== initial.snapshot ||
              synchronizedSnapshot)
          ) {
            yield* Ref.set(stagedCatchUp, {
              snapshot: workingSnapshot.value,
              synchronizedSnapshot,
            });
          }
          return;
        }

        yield* Ref.set(stagedCatchUp, null);
        if (synchronizedSnapshot) {
          yield* Ref.set(hasSynchronizedSnapshot, true);
        }
        if (Option.isNone(workingSnapshot)) return;
        const snapshotChanged = workingSnapshot !== initial.snapshot;
        const statusChanged =
          (sawSynchronized || snapshotChanged) &&
          (initial.status !== "live" || Option.isSome(initial.error));
        if (!snapshotChanged && !statusChanged) return;
        yield* SubscriptionRef.set(state, {
          snapshot: workingSnapshot,
          status: "live",
          error: Option.none(),
        });
        if (snapshotChanged) {
          yield* Queue.offer(persistence, workingSnapshot.value);
        }
      }),
    );
  });

  const getEffectiveSnapshot = Effect.gen(function* () {
    const staged = yield* Ref.get(stagedCatchUp);
    if (staged !== null) return Option.some(staged.snapshot);
    return (yield* SubscriptionRef.get(state)).snapshot;
  });

  const foregroundResubscriptions = Option.match(wakeups, {
    onNone: () => Stream.never,
    onSome: (service) =>
      service.changes.pipe(Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup)),
  });

  yield* setSynchronizing;
  yield* Effect.forkScoped(
    subscribeDynamic(
      ORCHESTRATION_WS_METHODS.subscribeShell,
      Effect.fn("EnvironmentShellState.makeSubscribeInput")(function* (session) {
        yield* applyLock.withPermits(1)(flushStagedLocked({ mode: "synchronizing" }));
        const config = yield* session.initialConfig.pipe(Effect.orElseSucceed(() => null));
        const supportsCompletionMarker = config?.shellResumeCompletionMarker === true;
        const options = {
          ...(supportsCompletionMarker ? { requestCompletionMarker: true as const } : {}),
          ...(config?.shellStatusDeltas ? { statusDeltas: true as const } : {}),
        };
        yield* Ref.set(awaitingCompletion, supportsCompletionMarker);
        yield* setSynchronizing;

        if (needsSnapshot) return options;
        // Once this process has synchronized the shell, any later session
        // (a reconnect or a foreground resubscribe) resumes from the in-memory
        // cursor. The server replays the gap, or sends a fresh snapshot itself
        // when the gap is too large, pruned, or ahead of its head. Only a cold
        // start, holding nothing better than the disk cache, refreshes over HTTP.
        let effectiveSnapshot = yield* getEffectiveSnapshot;
        const canResumeInMemory =
          (yield* Ref.get(hasSynchronizedSnapshot)) &&
          Option.isSome(effectiveSnapshot) &&
          effectiveSnapshot.value.snapshotSequence > 0;
        if (!canResumeInMemory) {
          const prepared = yield* SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () =>
                  SubscriptionRef.changes(supervisor.prepared).pipe(
                    Stream.filter(Option.isSome),
                    Stream.map((value) => value.value),
                    Stream.runHead,
                    Effect.map(Option.getOrThrow),
                  ),
              }),
            ),
          );
          const httpSnapshot = yield* snapshotLoader.load(prepared);
          if (Option.isSome(httpSnapshot)) {
            yield* applyItems([{ kind: "snapshot", snapshot: httpSnapshot.value }]);
            effectiveSnapshot = yield* getEffectiveSnapshot;
          }
        }

        // Keep the cursor even when the HTTP refresh failed or timed out: the
        // server decides whether a replay is safe, and dropping the cursor would
        // force a second full snapshot over the socket.
        if (Option.isNone(effectiveSnapshot) || effectiveSnapshot.value.snapshotSequence <= 0) {
          return options;
        }
        if (!supportsCompletionMarker) {
          // Without a completion marker there is no synchronized signal for a
          // resumed subscription, so report live immediately, like threads.
          yield* SubscriptionRef.update(state, (value) => ({
            ...value,
            status: "live" as const,
            error: Option.none(),
          }));
        }
        return {
          afterSequence: effectiveSnapshot.value.snapshotSequence,
          ...options,
        };
      }),
      {
        onExpectedFailure: (cause) => setStreamError(Cause.squash(cause)),
        retryExpectedFailureAfter: expectedFailureRetryDelay,
        resubscribe: Stream.merge(foregroundResubscriptions, Stream.fromQueue(resetShell)),
      },
    ).pipe(Stream.runForEachArray(applyItems)),
  );
  yield* SubscriptionRef.changes(supervisor.state).pipe(
    Stream.runForEach((connectionState) => {
      switch (connectionProjectionPhase(connectionState)) {
        case "synchronizing":
          return setSynchronizing;
        case "disconnected":
          return setDisconnected;
        case "ready":
          return setReady;
      }
    }),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const staged = yield* Ref.get(stagedCatchUp);
      if (staged !== null) {
        yield* persist(staged.snapshot);
      }
    }),
  );

  return state;
});

function shellStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentShellState().pipe(Effect.map(SubscriptionRef.changes))),
  );
}

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  /**
   * An enabled environment has not finished reading its cached shell yet.
   * Lists hold their first paint on this so environments whose caches land a
   * few hundred milliseconds apart appear together instead of one at a time.
   */
  readonly hasPendingCachedShell: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly hasCachedShell: boolean;
  readonly hasLiveShell: boolean;
  readonly firstError: string | null;
  readonly latestSnapshotUpdatedAt: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasPendingCachedShell: false,
  hasSynchronizingShell: false,
  hasCachedShell: false,
  hasLiveShell: false,
  firstError: null,
  latestSnapshotUpdatedAt: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasPendingCachedShell === right.hasPendingCachedShell &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.hasCachedShell === right.hasCachedShell &&
    left.hasLiveShell === right.hasLiveShell &&
    left.firstError === right.firstError &&
    left.latestSnapshotUpdatedAt === right.latestSnapshotUpdatedAt
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasPendingCachedShell = false;
    let hasSynchronizingShell = false;
    let hasCachedShell = false;
    let hasLiveShell = false;
    let firstError: string | null = null;
    let latestSnapshotUpdatedAt: string | null = null;

    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      hasPendingCachedShell ||= isPendingEnvironmentShellState(state);
      hasSynchronizingShell ||= state.status === "synchronizing";
      hasCachedShell ||= state.status === "cached";
      hasLiveShell ||= state.status === "live";
      if (firstError === null) {
        firstError = Option.getOrNull(state.error);
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
      const updatedAt = state.snapshot.value.updatedAt;
      if (latestSnapshotUpdatedAt === null || updatedAt > latestSnapshotUpdatedAt) {
        latestSnapshotUpdatedAt = updatedAt;
      }
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasPendingCachedShell,
      hasSynchronizingShell,
      hasCachedShell,
      hasLiveShell,
      firstError,
      latestSnapshotUpdatedAt,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | EnvironmentCacheStore | ShellSnapshotLoader | R,
    E
  >,
) {
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(shellStateChanges(environmentId), {
      initialValue: EMPTY_SHELL_STATE,
    }),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(stateAtom(environmentId))), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  return {
    stateAtom,
    stateValueAtom,
  };
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
