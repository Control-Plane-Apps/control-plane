import type {
  OrchestrationLatestTurn,
  OrchestrationSession,
  OrchestrationThreadActivity,
} from "@cp/contracts";

// Agent activity, pending sends and session rotation do not imply a live
// coordinator turn. Use the actual turn on both chat surfaces.
export function coordinatorThinkingSince(
  turn:
    | Pick<OrchestrationLatestTurn, "state" | "requestedAt" | "startedAt" | "completedAt">
    | null
    | undefined,
) {
  return turn?.state === "running" && !turn.completedAt
    ? (turn.startedAt ?? turn.requestedAt)
    : null;
}

export type SessionActivityLabel = "Compacting context…" | "Rotating coordinator session…" | null;

/** Rebuild the live indicator from this thread's events, including after replay. */
export function sessionActivityLabel(
  activities: readonly (Pick<
    OrchestrationThreadActivity,
    "kind" | "turnId" | "createdAt" | "sequence"
  > & { payload?: unknown })[],
  session: Pick<OrchestrationSession, "status" | "activeTurnId" | "updatedAt"> | null | undefined,
  latest: Pick<OrchestrationLatestTurn, "turnId" | "state" | "requestedAt"> | null | undefined,
  lastRequestAt?: string | null,
): SessionActivityLabel {
  if (session?.status !== "running" && session?.status !== "starting") return null;
  const active = session.activeTurnId;
  if (active && latest?.turnId === active && latest.state !== "running") return null;

  // Rotation happens during session preparation, before a turn is assigned.
  // Provider sequences can restart with the replacement session.
  let rotation: (typeof activities)[number] | undefined;
  let request = -1;
  const boundary = Math.max(
    Date.parse(latest?.requestedAt ?? "") || 0,
    Date.parse(lastRequestAt ?? "") || 0,
  );
  // Snapshots and streamed activities can arrive in different orders. Prefer
  // sequence within a turn and let the terminal event win timestamp ties.
  let last: (typeof activities)[number] | undefined;
  for (const event of activities) {
    if (event.kind.startsWith("session-rotation.")) {
      if (session.status !== "starting" || active || Date.parse(event.createdAt) < boundary)
        continue;
      const id = (event.payload as { rotationId?: unknown } | null)?.rotationId;
      const match = typeof id === "string" && /^session-rotation:.+:(\d+)$/.exec(id);
      if (!match) continue;
      const sequence = Number(match[1]);
      // A terminal wins over its own replayed start, even on a timestamp tie.
      if (
        sequence > request ||
        (sequence === request && event.kind !== "session-rotation.started")
      ) {
        rotation = event;
        request = sequence;
      }
      continue;
    }
    if (
      event.kind !== "context-compaction.started" &&
      event.kind !== "context-compaction" &&
      event.kind !== "context-compaction.ended" &&
      event.kind !== "context-compaction.failed" &&
      event.kind !== "provider.turn.start.failed" &&
      event.kind !== "runtime.error"
    )
      continue;
    if (event.turnId && event.turnId !== active) continue;
    if (!event.turnId) {
      // Unscoped manual requests do not own a turn. A later dispatch must
      // not revive an abandoned request, even when provider sequences reset.
      if (Date.parse(event.createdAt) < boundary) continue;
    }
    const order =
      last && last.sequence !== undefined && event.sequence !== undefined
        ? event.sequence - last.sequence
        : last
          ? Date.parse(event.createdAt) - Date.parse(last.createdAt)
          : 1;
    if (order > 0 || (order === 0 && event.kind !== "context-compaction.started")) last = event;
  }
  if (rotation) {
    if (
      last &&
      (last.kind === "runtime.error" || last.kind === "provider.turn.start.failed") &&
      Date.parse(last.createdAt) >= Date.parse(rotation.createdAt)
    )
      return null;
    return rotation.kind === "session-rotation.started" ? "Rotating coordinator session…" : null;
  }
  return last?.kind === "context-compaction.started" ? "Compacting context…" : null;
}
