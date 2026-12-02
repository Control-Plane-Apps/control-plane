import {
  statusDecisionButtonReplyText,
  type AssistantNeedsYouEntry,
  type AssistantNeedsYouMachine,
  type ExecutionEnvironmentCapabilities,
  type EnvironmentId,
} from "@t3tools/contracts";

/** A direct answer goes through the phone outbox. The home server adds the Status reference when forwarding a linked-machine reply. */
export function needsYouAnswerRoute(
  item: AssistantNeedsYouEntry & { readonly direct: boolean; readonly homeId: EnvironmentId },
  text: string,
) {
  if (item.stale || !text.trim()) return null;
  if (item.direct)
    return {
      kind: "direct",
      text: statusDecisionButtonReplyText(item.status, item.status.decision, text),
    } as const;
  return {
    kind: "linked",
    request: {
      environmentId: item.homeId,
      input: {
        environmentId: item.environmentId,
        projectId: item.projectId,
        coordinatorThreadId: item.coordinatorThreadId,
        statusId: item.status.id,
        openedAt: item.status.decision.openedAt,
        text,
      },
    },
  } as const;
}

/** The home and owner must both recognize the unversioned relay before offering it. */
export function canRelayStatusQuestion(
  host: Pick<ExecutionEnvironmentCapabilities, "assistantStatusQuestions"> | undefined,
  owner: Pick<AssistantNeedsYouMachine, "state" | "statusQuestions"> | undefined,
) {
  return (
    host?.assistantStatusQuestions === true &&
    owner?.state === "online" &&
    owner.statusQuestions === true
  );
}
