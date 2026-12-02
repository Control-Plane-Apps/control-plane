import { ClaudePlanRole, NonNegativeInt, ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const CLAUDE_PLAN_PEER_PATH = "/api/agent-machine/claude-plan";
export const ClaudePlanAssignment = Schema.Struct({
  instanceId: ProviderInstanceId,
  role: ClaudePlanRole,
  identity: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  revision: NonNegativeInt,
});
export type ClaudePlanAssignment = typeof ClaudePlanAssignment.Type;
