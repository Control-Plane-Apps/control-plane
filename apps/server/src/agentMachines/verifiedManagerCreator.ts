import type { RemoteAgentRecord } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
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

const active = (record: RemoteAgentRecord) =>
  record.state === "open" &&
  record.endedAt === null &&
  record.lastPhase !== "stale" &&
  !record.waitId &&
  !record.preservedMoveWaitId &&
  !record.unreachableSince &&
  !record.stoppingAt &&
  !record.handoff &&
  !record.inFlight?.suppressed;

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

function bound(child: RemoteAgentRecord, manager: RemoteAgentRecord) {
  const placement = child.creatorPlacement;
  return (
    !child.manager &&
    manager.manager === true &&
    active(child) &&
    active(manager) &&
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
    !bound(worker, creator)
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
export const makeVerifiedManagerCreator = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const store = Option.getOrUndefined(yield* Effect.serviceOption(RemoteAgentStore));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const secrets = Option.getOrUndefined(yield* Effect.serviceOption(ServerSecretStore));
  const http = Option.getOrUndefined(yield* Effect.serviceOption(HttpClient.HttpClient));
  const environment = Option.getOrUndefined(yield* Effect.serviceOption(ServerEnvironment));

  return (child: RemoteAgentRecord, manager: RemoteAgentRecord): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (
        !sql ||
        !store ||
        !settings ||
        !secrets ||
        !http ||
        !environment ||
        !bound(child, manager) ||
        Option.isSome(yield* Effect.serviceOption(sql.transactionService))
      )
        return false;
      const { machineId, homeProjectId, creatorThreadId, threadId, peerProjectId } = manager;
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
        peerCreatedAt: manager.peerCreatedAt ?? manager.createdAt,
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (!verified) return false;
      const after = yield* link;
      return after?.baseUrl === before.baseUrl && after.token === before.token && (yield* current);
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
});
