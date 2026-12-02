import * as Schema from "effect/Schema";

/** One missed poll can be a transient timeout on the home or linked machine. */
export const REMOTE_AGENT_OUTAGE_GRACE_MS = 60_000;

export const AgentPhase = Schema.Literals([
  "idle",
  "starting",
  "running",
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
  "stale",
]);
export type AgentPhase = typeof AgentPhase.Type;
