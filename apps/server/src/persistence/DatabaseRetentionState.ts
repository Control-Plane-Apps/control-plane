import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { claudeCursorAccount } from "../claudePlans/cursor.ts";

export const ATTACHMENT_CLEANUP_PROJECTOR_NAME = "projection.attachment-cleanup";

export type ThreadProviderHistorySwitchReason =
  | "initial"
  | "switch"
  | "rotation"
  | "account-handover"
  | "prune-snapshot";

export interface OrchestrationRetentionStateRow {
  readonly prunedThroughSequence: number;
  readonly lastPrunedAt: string | null;
  readonly lastVacuumAt: string | null;
  readonly autoVacuumMigratedAt: string | null;
  readonly updatedAt: string;
}

export const readPrunedThroughSequence = (sql: SqlClient.SqlClient): Effect.Effect<number> =>
  sql<{ readonly prunedThroughSequence: number }>`
    SELECT pruned_through_sequence AS "prunedThroughSequence"
    FROM orchestration_retention_state
    WHERE id = 1
    LIMIT 1
  `.pipe(
    Effect.map((rows) => {
      const value = rows[0]?.prunedThroughSequence;
      return typeof value === "number" && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : 0;
    }),
    // Gracefully fall back to 0 when inspecting a minimal or pre-077 database.
    Effect.catch(() => Effect.succeed(0)),
  );

export const readRetentionState = (
  sql: SqlClient.SqlClient,
): Effect.Effect<OrchestrationRetentionStateRow | null> =>
  sql<OrchestrationRetentionStateRow>`
    SELECT
      pruned_through_sequence AS "prunedThroughSequence",
      last_pruned_at AS "lastPrunedAt",
      last_vacuum_at AS "lastVacuumAt",
      auto_vacuum_migrated_at AS "autoVacuumMigratedAt",
      updated_at AS "updatedAt"
    FROM orchestration_retention_state
    WHERE id = 1
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows[0] ?? null),
    Effect.catch(() => Effect.succeed(null)),
  );

export const hasCompactedLiveThreadHistory = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<string | null> =>
  sql<{ readonly historyPrunedBeforeAt: string | null }>`
    SELECT history_pruned_before_at AS "historyPrunedBeforeAt"
    FROM thread_provider_history_index
    WHERE thread_id = ${threadId}
      AND history_pruned_before_at IS NOT NULL
    ORDER BY last_active_at DESC
    LIMIT 1
  `.pipe(
    Effect.map((rows) => rows[0]?.historyPrunedBeforeAt ?? null),
    Effect.catch(() => Effect.succeed(null)),
  );

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractProviderSessionIdFromCursor(
  resumeCursorJson: string | null | undefined,
): string | null {
  const parsed = parseJsonObject(resumeCursorJson);
  if (!parsed) return null;
  const candidateKeys = [
    "sessionId",
    "providerSessionId",
    "threadId",
    "conversationId",
    "claudeSessionId",
    "codexThreadId",
    "id",
  ] as const;
  for (const key of candidateKeys) {
    const value = parsed[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

export function extractClaudeAccountIdFromCursor(
  resumeCursorJson: string | null | undefined,
): string | null {
  const parsed = parseJsonObject(resumeCursorJson);
  if (!parsed) return null;
  return claudeCursorAccount(parsed) ?? null;
}
