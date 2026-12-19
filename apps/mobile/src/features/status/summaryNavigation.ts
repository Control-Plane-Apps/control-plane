import { StackActions, type NavigationState } from "@react-navigation/native";

/** Reuse the coordinator under Summary without replacing its live composer. */
export function summaryCoordinatorAction(
  state: Pick<NavigationState, "routes" | "index"> | undefined,
  environmentId: string,
  threadId: string,
  decisionsOpen: boolean,
) {
  const below = state?.routes[state.index - 1];
  const params = below?.params as { threadId?: string; environmentId?: string } | undefined;
  if (
    below?.name === "Thread" &&
    params?.threadId === threadId &&
    params.environmentId === environmentId
  ) {
    return decisionsOpen
      ? StackActions.popTo("Thread", { decisionsOpen }, { merge: true })
      : StackActions.pop();
  }
  return StackActions.replace("Thread", {
    environmentId,
    threadId,
    ...(decisionsOpen ? { decisionsOpen, projectCoordinator: true } : {}),
  });
}
