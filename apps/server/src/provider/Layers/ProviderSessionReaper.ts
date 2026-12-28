import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
} from "../Services/ProviderSessionDirectory.ts";
import {
  ProviderSessionReaper,
  type ProviderSessionReaperShape,
} from "../Services/ProviderSessionReaper.ts";
import { forkParked } from "../../serverActivation.ts";
import { ProviderService } from "../Services/ProviderService.ts";

export const DEFAULT_INACTIVITY_THRESHOLD_MS = 15 * 60 * 1000;
export const DEFAULT_SWEEP_INTERVAL_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_IDLE_SESSIONS = 6;

export interface ProviderSessionReaperLiveOptions {
  readonly inactivityThresholdMs?: number;
  readonly sweepIntervalMs?: number;
  readonly maxIdleSessions?: number;
}

interface IdleReapCandidate {
  readonly binding: ProviderRuntimeBindingWithMetadata;
  readonly lastActivityMs: number;
  readonly idleDurationMs: number;
}

const makeProviderSessionReaper = (options?: ProviderSessionReaperLiveOptions) =>
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;

    const inactivityThresholdMs = Math.max(
      1,
      options?.inactivityThresholdMs ?? DEFAULT_INACTIVITY_THRESHOLD_MS,
    );
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    const maxIdleSessions = Math.max(
      0,
      Math.floor(options?.maxIdleSessions ?? DEFAULT_MAX_IDLE_SESSIONS),
    );

    const stopIdleBinding = (
      binding: ProviderRuntimeBindingWithMetadata,
      idleDurationMs: number,
      reason: "inactivity_threshold" | "idle_session_cap",
    ) => {
      // Earlier stops in the same sweep take time. A session that resumed or
      // took a turn meanwhile has a newer binding than the one judged idle.
      const stillIdle = directory
        .listBindings()
        .pipe(
          Effect.map((bindings) =>
            bindings.some(
              (current) =>
                current.threadId === binding.threadId && current.lastSeenAt === binding.lastSeenAt,
            ),
          ),
        );
      return providerService.stopIdleSession(binding.threadId, stillIdle).pipe(
        Effect.tap((stopped) =>
          stopped
            ? Effect.logInfo("provider.session.reaped", {
                threadId: binding.threadId,
                provider: binding.provider,
                idleDurationMs,
                reason,
              })
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.session.reaper.stop-failed", {
            threadId: binding.threadId,
            provider: binding.provider,
            idleDurationMs,
            reason,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    };

    const sweep = Effect.gen(function* () {
      const bindings = yield* directory.listBindings();
      const now = yield* Clock.currentTimeMillis;
      let reapedCount = 0;

      const activeBindings: Array<{
        readonly binding: ProviderRuntimeBindingWithMetadata;
        readonly lastSeenMs: number;
      }> = [];

      for (const binding of bindings) {
        if (binding.status === "stopped") {
          continue;
        }
        if (yield* providerService.isSessionBusy(binding.threadId)) {
          yield* Effect.logDebug("provider.session.reaper.skipped-busy", {
            threadId: binding.threadId,
          });
          continue;
        }

        const lastSeenMs = Date.parse(binding.lastSeenAt);
        if (Number.isNaN(lastSeenMs)) {
          yield* Effect.logWarning("provider.session.reaper.invalid-last-seen", {
            threadId: binding.threadId,
            provider: binding.provider,
            lastSeenAt: binding.lastSeenAt,
          });
          continue;
        }

        activeBindings.push({ binding, lastSeenMs });
      }

      const mightExceedIdleCap = activeBindings.length > maxIdleSessions;
      const idleCandidates: IdleReapCandidate[] = [];

      for (const { binding, lastSeenMs } of activeBindings) {
        if (!mightExceedIdleCap && now - lastSeenMs < inactivityThresholdMs) {
          continue;
        }

        const thread = yield* projectionSnapshotQuery
          .getThreadShellById(binding.threadId)
          .pipe(Effect.map(Option.getOrUndefined));
        // Ingestion updates this timestamp alongside activeTurnId when a turn
        // settles. Long turns must get a full idle window after that transition,
        // even though the binding was last touched when the turn was sent.
        const sessionUpdatedAtMs =
          thread?.session?.updatedAt !== undefined
            ? Date.parse(thread.session.updatedAt)
            : Number.NaN;
        const lastActivityMs = Number.isNaN(sessionUpdatedAtMs)
          ? lastSeenMs
          : Math.max(lastSeenMs, sessionUpdatedAtMs);
        const idleDurationMs = now - lastActivityMs;

        if (!mightExceedIdleCap && idleDurationMs < inactivityThresholdMs) {
          continue;
        }
        if (thread?.session?.activeTurnId != null) {
          yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
            threadId: binding.threadId,
            activeTurnId: thread.session.activeTurnId,
            idleDurationMs,
          });
          continue;
        }

        // The turn can settle while background work runs on (subagent
        // fleets, workflow runs, Monitor watch loops). Those live inside the
        // provider process, so stopping the session would kill them silently,
        // and nothing bumps lastSeenAt between turns.
        if (thread?.backgroundLiveness != null) {
          yield* Effect.logDebug("provider.session.reaper.skipped-background-work", {
            threadId: binding.threadId,
            backgroundLiveness: thread.backgroundLiveness,
            idleDurationMs,
          });
          continue;
        }

        if (thread?.hasPendingApprovals === true) {
          yield* Effect.logDebug("provider.session.reaper.skipped-pending-approval", {
            threadId: binding.threadId,
            idleDurationMs,
          });
          continue;
        }

        if (thread?.hasPendingUserInput === true) {
          yield* Effect.logDebug("provider.session.reaper.skipped-pending-user-input", {
            threadId: binding.threadId,
            idleDurationMs,
          });
          continue;
        }

        if (idleDurationMs >= inactivityThresholdMs) {
          const reaped = yield* stopIdleBinding(binding, idleDurationMs, "inactivity_threshold");
          if (reaped) {
            reapedCount += 1;
          }
          continue;
        }

        idleCandidates.push({ binding, lastActivityMs, idleDurationMs });
      }

      if (idleCandidates.length > maxIdleSessions) {
        idleCandidates.sort(
          (left, right) =>
            left.lastActivityMs - right.lastActivityMs ||
            left.binding.threadId.localeCompare(right.binding.threadId),
        );
        const excessCount = idleCandidates.length - maxIdleSessions;
        for (const candidate of idleCandidates.slice(0, excessCount)) {
          const reaped = yield* stopIdleBinding(
            candidate.binding,
            candidate.idleDurationMs,
            "idle_session_cap",
          );
          if (reaped) {
            reapedCount += 1;
          }
        }
      }

      if (reapedCount > 0) {
        yield* Effect.logInfo("provider.session.reaper.sweep-complete", {
          reapedCount,
          totalBindings: bindings.length,
        });
      }
    });

    const start: ProviderSessionReaperShape["start"] = () =>
      Effect.gen(function* () {
        yield* forkParked(
          sweep.pipe(
            Effect.catch((error: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-failed", {
                error,
              }),
            ),
            Effect.catchDefect((defect: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-defect", {
                defect,
              }),
            ),
            Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
          ),
        );

        yield* Effect.logInfo("provider.session.reaper.started", {
          inactivityThresholdMs,
          sweepIntervalMs,
          maxIdleSessions,
        });
      });

    return {
      start,
    } satisfies ProviderSessionReaperShape;
  });

export const makeProviderSessionReaperLive = (options?: ProviderSessionReaperLiveOptions) =>
  Layer.effect(ProviderSessionReaper, makeProviderSessionReaper(options));

export const ProviderSessionReaperLive = makeProviderSessionReaperLive();
