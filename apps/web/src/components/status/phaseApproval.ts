import {
  type CommandId,
  type DispatchResult,
  type ManagerPhaseApproval,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";

export function phaseApproval(input: {
  projectId: ProjectId;
  destinationId: string;
  managers: readonly ThreadId[];
  workers: readonly ThreadId[];
  manager: string;
  worker: string;
  assignment: string;
  phase: string;
  action: string;
  prerequisites: readonly { worker: string; request: string }[];
}): ManagerPhaseApproval | undefined {
  const managerId = input.managers.find((id) => id === input.manager);
  const nextWorkerId = input.workers.find((id) => id === input.worker);
  if (
    !managerId ||
    (input.worker && !nextWorkerId) ||
    (!nextWorkerId && !input.prerequisites.length)
  )
    return;
  const assignmentId = input.assignment.trim();
  const phaseId = input.phase.trim();
  const action = input.action.trim();
  if (!assignmentId || !phaseId || !action) return;
  const results = [];
  for (const row of input.prerequisites) {
    const workerId = input.workers.find((id) => id === row.worker);
    if (!workerId || !row.request.trim()) return;
    results.push({ workerId, requestId: MessageId.make(row.request.trim()) });
  }
  return {
    projectId: input.projectId,
    destinationId: input.destinationId,
    managerId,
    ...(nextWorkerId ? { nextWorkerId } : {}),
    assignmentId,
    phaseId,
    action,
    results,
  };
}

export function approvalReceipt(commandId: CommandId, result: DispatchResult | undefined) {
  return result?.managerPhaseDecisionId === commandId
    ? `Approval recorded at sequence ${result.sequence}. Phase start is still unconfirmed.`
    : "Approval unconfirmed. Check the coordinator before trying again.";
}
