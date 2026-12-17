import type { AgentMachinesInput, AgentMachinesResult } from "@t3tools/contracts";

export function agentMachinesRpcResult(
  input: AgentMachinesInput,
  result: AgentMachinesResult,
): AgentMachinesResult {
  if (input.supportsPendingTurnover === true) return result;

  // A single unsupported row makes older readers reject the entire machine list.
  return {
    ...result,
    machines: result.machines.map((machine) => {
      const activity = machine.activity;
      if (!activity?.turnover) return machine;
      const turnover = activity.turnover.filter(
        (row) => row.completedAt !== undefined && row.state !== "released",
      );
      return { ...machine, activity: { ...activity, turnover } };
    }),
  };
}
