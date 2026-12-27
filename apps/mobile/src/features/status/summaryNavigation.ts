import { StackActions, type NavigationState } from "@react-navigation/native";

/** Reuse the coordinator under Summary without replacing its live composer. */
export function summaryCoordinatorAction(
  state: Pick<NavigationState, "routes" | "index"> | undefined,
  environmentId: string,
  threadId: string,
  decisionsOpen: boolean,
  statusCard?: import("@cp/client-runtime/state/projectSummary").StatusCardTarget,
) {
  const below = state?.routes[state.index - 1];
  const params = below?.params as { threadId?: string; environmentId?: string } | undefined;
  if (
    below?.name === "Thread" &&
    params?.threadId === threadId &&
    params.environmentId === environmentId
  ) {
    if (statusCard) return StackActions.popTo("Thread", { statusCard }, { merge: true });
    return decisionsOpen
      ? StackActions.popTo("Thread", { decisionsOpen }, { merge: true })
      : StackActions.pop();
  }
  return StackActions.replace("Thread", {
    environmentId,
    threadId,
    ...(statusCard ? { statusCard } : {}),
    ...(decisionsOpen ? { decisionsOpen, projectCoordinator: true } : {}),
  });
}
