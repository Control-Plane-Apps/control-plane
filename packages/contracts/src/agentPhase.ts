import * as Schema from "effect/Schema";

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
