import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Operators pin the same environment ID on every linked server. */
export function configuredClaudePlanOwner(
  self: EnvironmentId,
  linkedMachineCount: number,
  configured = process.env.T3CODE_CLAUDE_PLAN_OWNER_ENVIRONMENT_ID,
): EnvironmentId {
  if (configured?.trim()) return Schema.decodeUnknownSync(EnvironmentId)(configured.trim());
  if (linkedMachineCount === 0) return self;
  throw new Error("Set T3CODE_CLAUDE_PLAN_OWNER_ENVIRONMENT_ID to the owner on each linked server.");
}
