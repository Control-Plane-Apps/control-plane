import type { RemoteAgentRecord } from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  requestManagerProof,
  requirePeerIdentity,
  validatePeerBaseUrl,
} from "./AgentMachineClient.ts";
import { agentMachineSecretName, decodeTokenSecret } from "./machineToken.ts";
import { RemoteAgentStore } from "./RemoteAgentStore.ts";
import { isActivePlacement } from "./remoteAgentState.ts";

export interface VerifiedManagerCreatorOptions {
  readonly positiveCacheTtl?: Duration.Input;
  readonly negativeCacheTtl?: Duration.Input;
  readonly syncTimeout?: Duration.Input;
}

const MAX_VERIFICATION_CACHE_ENTRIES = 512;

interface CacheEntry {
  readonly value: boolean;
  readonly expiresAtMs: number;
}

function makeSingleFlightBooleanCache(input: {
  readonly positiveTtlMs: number;
  readonly negativeTtlMs: number;
}) {
  const entries = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Deferred.Deferred<boolean>>();

  const writeEntry = (key: string, value: boolean, completedAtMs: number) => {
    const ttlMs = value ? input.positiveTtlMs : input.negativeTtlMs;
    if (ttlMs <= 0) return;
    if (!entries.has(key) && entries.size >= MAX_VERIFICATION_CACHE_ENTRIES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(key, {
      value,
      expiresAtMs: completedAtMs + ttlMs,
    });
  };

  const getFresh = (key: string, nowMs: number): boolean | undefined => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (nowMs < entry.expiresAtMs) {
      return entry.value;
    }
    entries.delete(key);
    return undefined;
  };

  const getOrStart = <E>(
    key: string,
    compute: Effect.Effect<boolean, E>,
  ): Effect.Effect<{
    readonly fromCache: boolean;
    readonly value?: boolean;
    readonly deferred?: Deferred.Deferred<boolean>;
  }> =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const fresh = getFresh(key, nowMs);
      if (fresh !== undefined) {
        return { fromCache: true, value: fresh };
      }
      const existing = inFlight.get(key);
      if (existing !== undefined) {
        return { fromCache: false, deferred: existing };
      }
      const deferred = yield* Deferred.make<boolean>();
      inFlight.set(key, deferred);
      const fiberEffect = compute.pipe(
        Effect.catchCause(() => Effect.succeed(false)),
        Effect.tap((value) =>
          Effect.gen(function* () {
            const completedAtMs = yield* Clock.currentTimeMillis;
            writeEntry(key, value, completedAtMs);
            yield* Deferred.succeed(deferred, value);
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            if (inFlight.get(key) === deferred) {
              inFlight.delete(key);
            }
            yield* Deferred.succeed(deferred, false);
          }),
        ),
      );
      yield* Effect.forkDetach(fiberEffect);
      return { fromCache: false, deferred };
    });

  return { getOrStart };
}

const matches = (record: RemoteAgentRecord, expected: RemoteAgentRecord) =>
  record.threadId === expected.threadId &&
  record.homeProjectId === expected.homeProjectId &&
  record.creatorThreadId === expected.creatorThreadId &&
  record.manager === expected.manager &&
  record.runtimeMode === expected.runtimeMode &&
  record.placementOrigin?.machineId === expected.placementOrigin?.machineId &&
  record.placementOrigin?.projectId === expected.placementOrigin?.projectId &&
  record.createdAt === expected.createdAt &&
  record.machineId === expected.machineId &&
  record.peerProjectId === expected.peerProjectId &&
  (record.peerCreatedAt ?? record.createdAt) === (expected.peerCreatedAt ?? expected.createdAt);

export function boundManagerPlacement(
  child: RemoteAgentRecord,
  manager: RemoteAgentRecord,
  closing = false,
) {
  const placement = child.creatorPlacement;
  return (
    !child.manager &&
    manager.manager === true &&
    (isActivePlacement(child) ||
      (closing &&
        child.state === "settled" &&
        !!child.endedAt &&
        !child.archiveConfirmed &&
        !child.inFlight &&
        !child.queuedSends.length &&
        !child.stoppingAt &&
        !child.waitId &&
        !child.preservedMoveWaitId &&
        !child.unreachableSince &&
        !child.handoff)) &&
    isActivePlacement(manager) &&
    !!child.threadId &&
    !!child.machineId &&
    !!child.peerProjectId &&
    !!child.createdAt &&
    !!manager.threadId &&
    !!manager.creatorThreadId &&
    !!manager.homeProjectId &&
    child.creatorThreadId === manager.threadId &&
    child.homeProjectId === manager.homeProjectId &&
    new Set([child.threadId, manager.threadId, manager.creatorThreadId]).size === 3 &&
    !!placement &&
    !!placement.createdAt &&
    placement.createdAt === manager.createdAt &&
    !!placement.peerCreatedAt &&
    placement.peerCreatedAt === (manager.peerCreatedAt ?? manager.createdAt) &&
    !!placement.machineId &&
    placement.machineId === manager.machineId &&
    !!placement.peerProjectId &&
    placement.peerProjectId === manager.peerProjectId
  );
}

// Reuse only the local checks at commit. Never call the peer while holding SQLite.
export const currentManagerCreator = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  records: readonly RemoteAgentRecord[],
  child: RemoteAgentRecord,
  manager: RemoteAgentRecord,
  closing = false,
) {
  const { homeProjectId, creatorThreadId, threadId } = manager;
  const [worker, extraWorker] = records.filter((r) => r.threadId === child.threadId);
  const [creator, extraCreator] = records.filter((r) => r.threadId === threadId);
  if (
    !worker ||
    extraWorker ||
    !creator ||
    extraCreator ||
    records.some((r) => r.threadId === creatorThreadId) ||
    !matches(worker, child) ||
    !matches(creator, manager) ||
    !boundManagerPlacement(worker, creator, closing)
  )
    return false;
  const rows = yield* sql`SELECT 1 FROM projection_projects p
    JOIN projection_threads t ON t.project_id = p.project_id
    WHERE p.project_id = ${homeProjectId} AND p.deleted_at IS NULL
      AND json_extract(p.assistant_json, '$.coordinatorThreadId') = ${creatorThreadId}
      AND json_extract(p.assistant_json, '$.archivedAt') IS NULL
      AND json_extract(p.assistant_json, '$.retiredAt') IS NULL
      AND json_extract(p.assistant_json, '$.scope') IS NOT 'global'
      AND t.thread_id = ${creatorThreadId} AND t.deleted_at IS NULL
      AND t.archived_at IS NULL AND t.settled_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM projection_threads WHERE thread_id IN (${child.threadId}, ${threadId}))`;
  return rows.length === 1;
});

// AgentMachines depends on the snapshot query itself. Use only its underlying link services here.
export const makeVerifiedManagerCreatorWithOptions = (options?: VerifiedManagerCreatorOptions) =>
  Effect.gen(function* () {
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const store = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
    const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
    const secrets = Option.getOrUndefined(yield* Effect.serviceOption(ServerSecretStore));
    const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
    const environment = Option.getOrUndefined(yield* Effect.serviceOption(ServerEnvironment));

    const positiveTtlMs =
      options?.positiveCacheTtl !== undefined
        ? Duration.toMillis(Duration.fromInputUnsafe(options.positiveCacheTtl))
        : 0;
    const negativeTtlMs =
      options?.negativeCacheTtl !== undefined
        ? Duration.toMillis(Duration.fromInputUnsafe(options.negativeCacheTtl))
        : 0;
    const syncTimeoutDuration =
      options?.syncTimeout !== undefined
        ? Duration.fromInputUnsafe(options.syncTimeout)
        : undefined;
    const useCache = positiveTtlMs > 0 || negativeTtlMs > 0 || syncTimeoutDuration !== undefined;

    const identityCache = useCache
      ? makeSingleFlightBooleanCache({ positiveTtlMs, negativeTtlMs })
      : null;
    const proofCache = useCache
      ? makeSingleFlightBooleanCache({ positiveTtlMs, negativeTtlMs })
      : null;

    return (child: RemoteAgentRecord, manager: RemoteAgentRecord): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (
          !sql ||
          !store ||
          !settings ||
          !secrets ||
          !http ||
          !environment ||
          !boundManagerPlacement(child, manager) ||
          Option.isSome(yield* Effect.serviceOption(sql.transactionService))
        )
          return false;
        const { machineId, homeProjectId, creatorThreadId, threadId, peerProjectId } = manager;
        const peerCreatedAt = manager.peerCreatedAt ?? manager.createdAt;
        const home = yield* environment.getEnvironmentId;
        if (
          home === machineId ||
          (manager.placementOrigin &&
            (manager.placementOrigin.machineId !== home ||
              manager.placementOrigin.projectId !== homeProjectId))
        )
          return false;
        const current = store.listForStatus.pipe(
          Effect.flatMap((records) => currentManagerCreator(sql, records, child, manager)),
        );
        const link = Effect.gen(function* () {
          const config = (yield* settings.getSettings).agentPlacement.machines[machineId];
          if (!config?.enabled) return null;
          const baseUrl = yield* validatePeerBaseUrl(config.baseUrl);
          const bytes = yield* secrets.get(agentMachineSecretName(machineId));
          if (Option.isNone(bytes)) return null;
          const secret = Option.getOrNull(decodeTokenSecret(new TextDecoder().decode(bytes.value)));
          if (
            !secret?.tagged ||
            !secret.token ||
            !(Date.parse(secret.expiresAt) > (yield* Clock.currentTimeMillis))
          )
            return null;
          return { baseUrl, token: secret.token };
        });
        if (!(yield* current)) return false;
        const before = yield* link;
        if (!before) return false;

        if (!useCache || !identityCache || !proofCache) {
          const descriptor = yield* requirePeerIdentity(before.baseUrl, machineId).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          );
          if (descriptor.capabilities.remoteManagerV1 !== true) return false;
          const verified = yield* requestManagerProof(before.baseUrl, before.token, {
            machineId,
            homeProjectId,
            creatorThreadId,
            threadId,
            peerProjectId,
            peerCreatedAt,
          }).pipe(Effect.provideService(HttpClient.HttpClient, http));
          if (!verified) return false;
          const after = yield* link;
          return (
            after?.baseUrl === before.baseUrl && after.token === before.token && (yield* current)
          );
        }

        const identityKey = `${machineId}\0${before.baseUrl}`;
        const proofKey = `${machineId}\0${before.baseUrl}\0${before.token}\0${homeProjectId}\0${creatorThreadId}\0${threadId}\0${peerProjectId}\0${peerCreatedAt}`;

        const lookup = yield* proofCache.getOrStart(
          proofKey,
          Effect.gen(function* () {
            const identityLookup = yield* identityCache.getOrStart(
              identityKey,
              requirePeerIdentity(before.baseUrl, machineId).pipe(
                Effect.map((descriptor) => descriptor.capabilities.remoteManagerV1 === true),
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            );
            const hasRemoteManager = identityLookup.fromCache
              ? identityLookup.value === true
              : yield* Deferred.await(identityLookup.deferred!);
            if (!hasRemoteManager) return false;
            return yield* requestManagerProof(before.baseUrl, before.token, {
              machineId,
              homeProjectId,
              creatorThreadId,
              threadId,
              peerProjectId,
              peerCreatedAt,
            }).pipe(Effect.provideService(HttpClient.HttpClient, http));
          }),
        );

        if (lookup.fromCache) {
          return lookup.value === true;
        }

        const awaitProof = Deferred.await(lookup.deferred!);
        const verified =
          syncTimeoutDuration !== undefined
            ? Option.getOrElse(
                yield* awaitProof.pipe(Effect.timeoutOption(syncTimeoutDuration)),
                () => false,
              )
            : yield* awaitProof;
        if (!verified) return false;
        const after = yield* link;
        return (
          after?.baseUrl === before.baseUrl && after.token === before.token && (yield* current)
        );
      }).pipe(Effect.catchCause(() => Effect.succeed(false)));
  });

export const makeVerifiedManagerCreator = makeVerifiedManagerCreatorWithOptions();
