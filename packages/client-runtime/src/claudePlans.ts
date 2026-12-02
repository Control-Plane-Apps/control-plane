import type { ClaudePlanState, SetClaudePlanInput } from "@t3tools/contracts";

/** Display the selection while its compare-and-set is pending. Peer receipts stay authoritative. */
export function optimisticClaudePlan(state: ClaudePlanState, input: SetClaudePlanInput): ClaudePlanState {
  if (input.instanceId !== state.instanceId || input.expectedRevision !== state[input.role].revision) {
    return state;
  }
  return {
    ...state,
    [input.role]: { accountId: input.accountId, revision: input.expectedRevision + 1 },
  };
}
