import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useMemo } from "react";

import { useProject } from "../../state/entities";
import { countWaitingDecisions, summaryButtonLabel } from "./projectManagers.logic";

/**
 * The Summary button in a Project thread's header (board Clean-Phone-3): the
 * number of decisions waiting in that Project for its badge, and the spoken
 * label. No Project or no decisions gives 0, which draws no badge.
 */
export function useProjectDecisionCount(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
): { readonly count: number; readonly accessibilityLabel: string } {
  const project = useProject(
    environmentId === null || projectId === null ? null : { environmentId, projectId },
  );
  const statuses = project?.assistant?.statuses;
  return useMemo(() => {
    const count = countWaitingDecisions(statuses);
    return { count, accessibilityLabel: summaryButtonLabel(count) };
  }, [statuses]);
}
