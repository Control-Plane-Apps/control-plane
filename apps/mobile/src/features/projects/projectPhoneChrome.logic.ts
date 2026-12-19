// Fork-owned. Pure chrome calculations for the iPhone Project coordinator screen.

/** Keep the owner's routing data intact, including for linked decisions. */
export function projectDecisions<
  T extends { environmentId: string; projectId: string; coordinatorThreadId: string },
>(
  decisions: readonly T[],
  project: {
    environmentId: string;
    id: string;
    assistant?: { coordinatorThreadId?: string } | null;
  },
) {
  return decisions.filter(
    (item) =>
      item.environmentId === project.environmentId &&
      item.projectId === project.id &&
      item.coordinatorThreadId === project.assistant?.coordinatorThreadId,
  );
}

/**
 * Decisions still awaiting an answer, excluding those optimistically sent in
 * this session. Mirrors MakeDecisions so the header count drops immediately
 * when the user answers a decision in the deck.
 */
export function pendingDecisionCount<T>(
  decisions: ReadonlyArray<T>,
  sentKeys: ReadonlySet<string>,
  keyOf: (item: T) => string,
): number {
  let count = 0;
  for (const item of decisions) {
    if (!sentKeys.has(keyOf(item))) {
      count += 1;
    }
  }
  return count;
}

/**
 * Available width for the centered iPhone coordinator title (favicon + name).
 * Reserves symmetrical horizontal insets for the left and right header buttons
 * so UIKit centers the title cleanly even when it truncates.
 */
export function coordinatorTitleMaxWidth(input: {
  readonly windowWidth: number;
  readonly safeAreaHorizontal: number;
  readonly hasStatusCount: boolean;
}): number {
  const sideInset = input.safeAreaHorizontal + (input.hasStatusCount ? 120 : 72);
  return Math.max(0, input.windowWidth - 2 * sideInset);
}

/** Whether the native stack back button should be visible on a thread screen. */
export function isThreadHeaderBackVisible(input: {
  readonly usesSplitView: boolean;
  readonly assistantTab: boolean;
  readonly hasProjectChrome: boolean;
}): boolean {
  return !input.usesSplitView && !input.assistantTab && !input.hasProjectChrome;
}

/**
 * Whether the iPhone thread header should replace the thread title with the
 * Project favicon + title. Scoped to coordinator threads so manager and worker
 * threads keep their own title and Project subtitle.
 */
export function shouldShowProjectHeaderTitle(input: {
  readonly isPhoneCoordinator: boolean;
  readonly hasPhoneProject: boolean;
  readonly hasAssistantScreen: boolean;
}): boolean {
  return !input.hasAssistantScreen && input.isPhoneCoordinator && input.hasPhoneProject;
}

/** Capability gates for the iPhone Project side menu action rows. */
export function projectSideMenuCapabilities(
  capabilities:
    | {
        readonly projectStatus?: boolean;
        readonly projectSchedules?: unknown;
      }
    | undefined,
): {
  readonly canViewSummary: boolean;
  readonly canSchedule: boolean;
} {
  return {
    canViewSummary: capabilities?.projectStatus === true,
    canSchedule: capabilities?.projectSchedules !== undefined,
  };
}
