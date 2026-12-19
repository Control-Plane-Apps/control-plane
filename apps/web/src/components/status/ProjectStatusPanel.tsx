import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type AssistantNeedsYouEntry,
  type ProjectStatus,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { nextSummaryDecision } from "@t3tools/client-runtime/state/projectSummary";
import { useEffect, useMemo, useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { useRightPanelStore } from "../../rightPanelStore";
import { useServerConfigs, useThreadShellsForProjectRefs } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ScrollArea } from "../ui/scroll-area";
import { DecisionDeck } from "./DecisionDeck";
import { ProjectSummary } from "./ProjectSummary";
import { SummaryInlineBack, SummaryPageView, useSummaryPages } from "./SummaryPages";
import { isRecommendationPending, recommendationButtonLabel } from "./projectStatus.logic";
import {
  decisionEntryKey,
  useAllProjectDecisions,
  useDecisionEntryActions,
} from "./useAllProjectDecisions";
import { useQueuedMessages } from "../../queuedMessageStore";

const MINUTE_MS = 60_000;

export interface ProjectStatusActions {
  /** Opens a question about the item, independent of its decision version. */
  readonly onQuestion: (status: ProjectStatus) => void;
  /** Other opens a reply to the decision version currently shown. */
  readonly onReply: (status: ProjectStatus) => void;
  /** The same tag, with a short question when the draft is empty. */
  readonly onAskForUpdate: (status: ProjectStatus) => void;
  /** Sends the recommendation through the composer's normal send path. */
  readonly onGoWithRecommendation: (status: ProjectStatus) => void;
  /** "Go with recommendation" messages already in the thread, by question version. */
  readonly sentRecommendations: ReadonlySet<string>;
}

/** Refresh relative ages and deadlines once per minute. */
export function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => window.clearInterval(interval);
  }, []);
  return now;
}

/**
 * The Status right-panel surface beside a Project's coordinator. Closes itself
 * when the thread's Project is gone or its server has no Status board.
 */
export function ProjectStatusPanel(
  props: {
    readonly threadRef: ScopedThreadRef;
    readonly project: EnvironmentProject | null;
  } & ProjectStatusActions,
) {
  const { threadRef, project } = props;
  const serverConfig = useServerConfigs().get(threadRef.environmentId) ?? null;
  const available =
    project?.assistant != null && serverConfig?.environment.capabilities.projectStatus === true;
  const settled = project !== null && serverConfig !== null;
  useEffect(() => {
    if (settled && !available) useRightPanelStore.getState().closeSurface(threadRef, "status");
  }, [available, settled, threadRef]);
  if (!available || project === null) return null;
  return <ProjectStatusPanelContent {...props} project={project} />;
}

/** The Summary and its pages, for callers that check availability on their own. */
export function ProjectStatusPanelContent(
  props: {
    readonly threadRef: ScopedThreadRef;
    readonly project: EnvironmentProject;
  } & ProjectStatusActions,
) {
  const { project, threadRef } = props;
  const navigate = useNavigate();
  const now = useMinuteNow();
  const projectRefs = useMemo(
    () => [scopeProjectRef(project.environmentId, project.id)],
    [project.environmentId, project.id],
  );
  const threads = useThreadShellsForProjectRefs(projectRefs);
  const threadKey = scopedThreadKey(threadRef);
  const queuedMessages = useQueuedMessages(threadKey);
  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(project.environmentId, threadId)),
    });

  // One row opens one thing; the panel title leads back.
  const pages = useSummaryPages(threadKey);
  // Make decisions covers every Project. This Project's decisions keep the
  // thread's own answer path; the rest go to their own coordinators.
  const allDecisions = useAllProjectDecisions();
  const entryActions = useDecisionEntryActions(allDecisions.liveEnvironmentIds);
  const [elsewhereSent, setElsewhereSent] = useState<ReadonlySet<string>>(() => new Set());
  const isHere = (entry: AssistantNeedsYouEntry) =>
    entry.environmentId === project.environmentId && entry.projectId === project.id;
  const isEntryPending = (entry: AssistantNeedsYouEntry) =>
    isHere(entry)
      ? isRecommendationPending({
          status: entry.status,
          queue: queuedMessages,
          sentKeys: props.sentRecommendations,
        })
      : elsewhereSent.has(decisionEntryKey(entry));
  const decisions = useDecisionRound({
    entries: allDecisions.queue,
    isPending: isEntryPending,
  });
  const answerElsewhere = async (entry: AssistantNeedsYouEntry, label: string) => {
    const key = decisionEntryKey(entry);
    setElsewhereSent((current) => new Set(current).add(key));
    if (await entryActions.answer(entry, label)) return;
    setElsewhereSent((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };
  const panelIsSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const current = decisions.current;
  const deck =
    current !== null ? (
      <DecisionDeck
        status={current.status}
        project={{ id: current.projectId, title: current.projectTitle, mark: current.mark }}
        position={decisions.position}
        total={decisions.total}
        sending={isEntryPending(current)}
        disabled={current.stale}
        onAnswer={(status) => {
          if (isHere(current)) props.onGoWithRecommendation(status);
          else if (status.decision)
            void answerElsewhere(current, recommendationButtonLabel(status.decision));
          decisions.answered(decisionEntryKey(current));
        }}
        onOther={(status) => {
          if (!isHere(current)) return entryActions.other(current);
          props.onReply(status);
          // A right panel sheet would cover the composer the reply goes to.
          if (panelIsSheet) useRightPanelStore.getState().close(threadRef);
        }}
        onClose={decisions.close}
        inPanelClassName="px-3 pt-2 pb-3"
      />
    ) : null;

  const statuses = project.assistant?.statuses ?? [];
  const coordinatorThreadId = project.assistant?.coordinatorThreadId ?? null;
  return (
    <section aria-label="Summary" className="flex h-full min-h-0 flex-col bg-(--surface) text-sm">
      <ScrollArea className="min-h-0 flex-1">
        {pages.page !== null && pages.inlineBack && pages.backLabel !== null ? (
          <SummaryInlineBack label={pages.backLabel} onBack={pages.back} />
        ) : null}
        {pages.page === null ? (
          <ProjectSummary
            statuses={statuses}
            coordinatorThreadId={coordinatorThreadId}
            threads={threads}
            decisionCount={decisions.count}
            decisionsOpen={decisions.open}
            onToggleDecisions={decisions.toggle}
            onOpen={pages.open}
          />
        ) : (
          <SummaryPageView
            page={pages.page}
            statuses={statuses}
            threads={threads}
            coordinatorThreadId={coordinatorThreadId}
            now={now}
            onOpen={pages.open}
            actions={{
              // A right panel sheet would cover the composer the tag goes to.
              onAsk: (status) => {
                props.onQuestion(status);
                if (panelIsSheet) useRightPanelStore.getState().close(threadRef);
              },
              onAskForUpdate: (status) => {
                props.onAskForUpdate(status);
                if (panelIsSheet) useRightPanelStore.getState().close(threadRef);
              },
              onOpenThread: (threadId) => openThread(ThreadId.make(threadId)),
              yourMove:
                coordinatorThreadId === null
                  ? null
                  : {
                      environmentId: project.environmentId,
                      projectId: project.id,
                      coordinatorThreadId,
                    },
            }}
          />
        )}
      </ScrollArea>
      {deck}
    </section>
  );
}

/**
 * One round of "Make decisions" across every Project: the questions open when
 * it started plus any that arrive, answered one at a time. Answering (here, in
 * a thread, or on another device) moves on to the next; the round ends when
 * none are left.
 */
function useDecisionRound(input: {
  readonly entries: ReadonlyArray<AssistantNeedsYouEntry>;
  readonly isPending: (entry: AssistantNeedsYouEntry) => boolean;
}) {
  const [round, setRound] = useState<{
    readonly order: ReadonlyArray<string>;
    readonly currentId: string;
    readonly answeredIds: ReadonlySet<string>;
  } | null>(null);
  const answeredIds = round?.answeredIds;
  const queue = input.entries
    .map((entry) => ({ id: decisionEntryKey(entry), entry }))
    .filter(({ id, entry }) => !input.isPending(entry) && !(answeredIds?.has(id) ?? false));
  const queueIds = new Set(queue.map((item) => item.id));
  const current =
    round === null
      ? null
      : (queue.find((item) => item.id === round.currentId) ??
        nextSummaryDecision(queue, round.currentId, round.order));
  const done = round === null ? 0 : round.order.filter((id) => !queueIds.has(id)).length;
  const start = () => {
    const first = queue[0];
    if (first === undefined) return;
    setRound({ order: queue.map((item) => item.id), currentId: first.id, answeredIds: new Set() });
  };
  const close = () => setRound(null);
  // A round with nothing left to answer is over.
  const open = round !== null && current !== null;
  return {
    open,
    count: queue.length,
    current: current?.entry ?? null,
    position: done + 1,
    total: done + queue.length,
    toggle: () => (open ? close() : start()),
    close,
    answered: (id: string) =>
      setRound((existing) => {
        if (existing === null) return existing;
        const answered = new Set(existing.answeredIds).add(id);
        const remaining = queue.filter((item) => !answered.has(item.id));
        const next = nextSummaryDecision(remaining, id, existing.order);
        if (next === null) return null;
        return {
          order: existing.order.includes(next.id) ? existing.order : [...existing.order, next.id],
          currentId: next.id,
          answeredIds: answered,
        };
      }),
  };
}
