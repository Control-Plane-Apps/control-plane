import type { ProviderRuntimeEvent } from "@cp/contracts";

// A background turn is one the agent starts by itself, for example when a
// background task reports back. No message started it, so it must neither take
// nor drop a message that is waiting for a turn of its own.

/** The adapter's label on the start of a background turn. */
export const isBackgroundTurnStart = (event: ProviderRuntimeEvent) =>
  event.type === "turn.started" && event.raw?.method?.endsWith("/synthetic-turn-start") === true;

/** Marks the command id of each session update that belongs to a background turn. */
export const BACKGROUND_SESSION_TAG = "background-session-set";

/** The same command ids in SQL. Ids from before this label never match. */
export const BACKGROUND_SESSION_GLOB = `provider:*:${BACKGROUND_SESSION_TAG}:*`;

export const isBackgroundSessionSet = (commandId: string | null) =>
  commandId?.startsWith("provider:") === true && commandId.includes(`:${BACKGROUND_SESSION_TAG}:`);
