import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { assistantNeedsYouKey } from "@t3tools/client-runtime/state/assistant-home";
import {
  summaryDecisionCountAcrossProjects,
  summaryDecisionQueueAcrossProjects,
} from "@t3tools/client-runtime/state/projectSummary";
import type { AssistantNeedsYouEntry } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";

import { useProjects } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { setComposerReply } from "../chat/composerReplyContext";
import {
  useAssistantHomeEnvironment,
  useGlobalAssistantProject,
  useSendStatusDecision,
} from "../assistant/useAssistant";
import { useAssistantNeedsYouState } from "../assistant/useAssistantNeedsYou";
import { remoteStatusReplyTagFor, statusReplyTagFor } from "./statusReplyStore";

// Fork-owned. "Make decisions" and the Summary badge cover every Project, so a
// decision can belong to a Project other than the thread on screen. Answers
// always go to the decision's own coordinator: directly when its machine is
// connected here, otherwise relayed by the Assistant's server.

/** Every Project's open decisions, as on the Assistant, keyed for a deck round. */
export function useAllProjectDecisions() {
  const state = useAssistantNeedsYouState();
  const queue = useMemo(() => summaryDecisionQueueAcrossProjects(state.boards), [state.boards]);
  const count = useMemo(() => summaryDecisionCountAcrossProjects(state.boards), [state.boards]);
  return { queue, count, liveEnvironmentIds: state.liveEnvironmentIds };
}

/** The Summary badge: the same total "Make decisions" steps through. */
export function useAllProjectDecisionCount(): number {
  return useAllProjectDecisions().count;
}

export const decisionEntryKey = (entry: AssistantNeedsYouEntry) => assistantNeedsYouKey(entry);

/** Answer or reply to a decision from any Project, through that Project's coordinator. */
export function useDecisionEntryActions(
  liveEnvironmentIds: ReadonlySet<AssistantNeedsYouEntry["environmentId"]>,
) {
  const navigate = useNavigate();
  const projects = useProjects();
  const submitDecision = useSendStatusDecision();
  const home = useAssistantHomeEnvironment();
  const assistant = useGlobalAssistantProject();
  const relay = useAtomCommand(serverEnvironment.assistantNeedsYouReply, { reportFailure: false });
  const panelIsSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);

  const localProjectOf = useCallback(
    (entry: AssistantNeedsYouEntry) =>
      liveEnvironmentIds.has(entry.environmentId)
        ? projects.find(
            (project) =>
              project.id === entry.projectId && project.environmentId === entry.environmentId,
          )
        : undefined,
    [liveEnvironmentIds, projects],
  );

  const answer = useCallback(
    async (entry: AssistantNeedsYouEntry, label: string): Promise<boolean> => {
      if (entry.stale) return false;
      const local = localProjectOf(entry);
      if (local) return submitDecision(local, entry.status, label);
      if (home === null) return false;
      const result = await relay({
        environmentId: home.environmentId,
        input: {
          environmentId: entry.environmentId,
          projectId: entry.projectId,
          coordinatorThreadId: entry.coordinatorThreadId,
          statusId: entry.status.id,
          openedAt: entry.status.decision.openedAt,
          text: label,
        },
      });
      return result._tag === "Success";
    },
    [home, localProjectOf, relay, submitDecision],
  );

  // "Other": a reply in the coordinator's composer, or the Assistant's when
  // the coordinator's machine is only reachable through the Assistant.
  const other = useCallback(
    (entry: AssistantNeedsYouEntry) => {
      const local = localProjectOf(entry);
      const assistantThreadId = assistant?.assistant?.coordinatorThreadId;
      const ref = local
        ? scopeThreadRef(entry.environmentId, entry.coordinatorThreadId)
        : assistant && assistantThreadId
          ? scopeThreadRef(assistant.environmentId, assistantThreadId)
          : null;
      if (ref === null) return;
      setComposerReply(scopedThreadKey(ref), {
        kind: "status",
        tag: local ? statusReplyTagFor(entry.status) : remoteStatusReplyTagFor(entry),
      });
      // A right panel sheet would cover the composer the reply goes to.
      if (panelIsSheet) useRightPanelStore.getState().close(ref);
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    },
    [assistant, localProjectOf, navigate, panelIsSheet],
  );

  return { answer, other };
}
