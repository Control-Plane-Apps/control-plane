import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  answeredLabel,
  statusKindSince,
  PROJECT_STATUS_QUESTION_MAX,
  type AssistantNeedsYouEntry,
  type ProjectStatus,
  type ScopedThreadRef,
  statusStallMinutesOf,
  type StatusStall,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { tasksForStatus } from "@t3tools/client-runtime/state/projects";
import type { Task } from "@t3tools/contracts";
import { nextSummaryDecision } from "@t3tools/client-runtime/state/projectSummary";
import { ChevronLeftIcon, ChevronRightIcon, ListTodoIcon } from "~/icons";
import { useEffect, useId, useMemo, useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { useRightPanelStore } from "../../rightPanelStore";
import { useServerConfigs, useThreadShellsForProjectRefs } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { statusTextClasses } from "../ui/status-pill";
import { ScrollArea } from "../ui/scroll-area";
import { StatusRowDetails, useStatusAutomation } from "./StatusRowDetails";
import { YourMoveActions } from "./YourMoveActions";
import { StatusRowReply } from "./StatusRowReply";
import { DecisionAge } from "./DecisionAge";
import { DecisionDeck } from "./DecisionDeck";
import { ProjectSummary } from "./ProjectSummary";
import {
  STATUS_GROUP_LABEL,
  describeLiveAgent,
  formatStatusAge,
  formatStatusAgeShort,
  isRecommendationPending,
  groupProjectStatuses,
  isStatusStale,
  recommendationButtonLabel,
  headerReplyTarget,
  statusReplyPlacement,
  statusStallFor,
  type StatusGroup,
} from "./projectStatus.logic";
import { PhaseApprovalAction } from "./PhaseApprovalAction";
import { StatusRefreshButton } from "./StatusRefreshButton";
import { useStatusRefresh } from "./useStatusRefresh";
import {
  decisionEntryKey,
  useAllProjectDecisions,
  useDecisionEntryActions,
} from "./useAllProjectDecisions";
import { useQueuedMessages } from "../../queuedMessageStore";
import { useTasks } from "../../state/tasks";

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
  /**
   * Sends the coordinator the "refresh the board" message; true when accepted.
   * Absent where the caller draws the refresh icon itself (the Assistant).
   */
  readonly onRequestRefresh?: () => boolean | Promise<boolean>;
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
  return (
    <ProjectStatusPanelContent
      {...props}
      project={project}
      stallMinutes={statusStallMinutesOf(serverConfig?.settings?.statusStallMinutes)}
    />
  );
}

/** The board itself, for callers that check availability on their own (the Assistant). */
export function ProjectStatusPanelContent(
  props: {
    readonly threadRef: ScopedThreadRef;
    readonly project: EnvironmentProject;
    readonly stallMinutes: number;
  } & ProjectStatusActions,
) {
  const { project, threadRef } = props;
  const navigate = useNavigate();
  const now = useMinuteNow();
  const groupIdPrefix = useId();
  const projectRefs = useMemo(
    () => [scopeProjectRef(project.environmentId, project.id)],
    [project.environmentId, project.id],
  );
  const threads = useThreadShellsForProjectRefs(projectRefs);
  const threadsById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );
  // Rows claiming work no agent is doing, by id, as of this minute.
  const stalls = useMemo(() => {
    const byId = new Map<string, StatusStall>();
    for (const status of project.assistant?.statuses ?? []) {
      const stall = statusStallFor(status, threadsById, now, props.stallMinutes);
      if (stall !== null) byId.set(status.id, stall);
    }
    return byId;
  }, [now, project.assistant?.statuses, props.stallMinutes, threadsById]);
  const { tasks } = useTasks();
  const groups = useMemo(
    () => groupProjectStatuses(project.assistant?.statuses ?? [], new Set(stalls.keys())),
    [project.assistant?.statuses, stalls],
  );
  const refresh = useStatusRefresh({
    environmentId: project.environmentId,
    statuses: project.assistant?.statuses,
    send: props.onRequestRefresh ?? (() => false),
  });
  const refreshButton =
    props.onRequestRefresh === undefined ? null : <StatusRefreshButton refresh={refresh} />;
  const threadKey = scopedThreadKey(threadRef);
  const queuedMessages = useQueuedMessages(threadKey);
  const automationFor = useStatusAutomation(project.environmentId, project.id);
  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(project.environmentId, threadId)),
    });

  // Expanded rows, by workstream id. Session only: a reopened panel starts collapsed.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  // The Summary first; the full board behind its rows and "View all".
  const [view, setView] = useState<"summary" | "board">("summary");
  const openBoard = (statusId?: string) => {
    if (statusId !== undefined) setExpanded(new Set([statusId]));
    setView("board");
  };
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
  const toggleRow = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const phaseApproval =
    project.assistant?.coordinatorThreadId === threadRef.threadId &&
    project.environmentId === threadRef.environmentId ? (
      <PhaseApprovalAction key={threadKey} project={project} threads={threads} />
    ) : null;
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

  if (view === "summary") {
    return (
      <section aria-label="Summary" className="flex h-full min-h-0 flex-col bg-(--surface) text-sm">
        <ScrollArea className="min-h-0 flex-1">
          <ProjectSummary
            statuses={project.assistant?.statuses ?? []}
            coordinatorThreadId={project.assistant?.coordinatorThreadId ?? null}
            threads={threads}
            decisionCount={decisions.count}
            decisionsOpen={decisions.open}
            onToggleDecisions={decisions.toggle}
            onOpenBoard={openBoard}
          >
            {phaseApproval}
          </ProjectSummary>
        </ScrollArea>
        {deck}
      </section>
    );
  }

  return (
    <section aria-label="Status" className="flex h-full min-h-0 flex-col bg-(--surface) text-sm">
      <ScrollArea className="min-h-0 flex-1">
        <div className="px-3 pt-2">
          <button
            type="button"
            onClick={() => setView("summary")}
            className="-ms-1 flex h-8 cursor-pointer items-center gap-1 rounded-pill ps-1.5 pe-3 text-[13px] font-medium text-(--text-2) hover:bg-(--hover) hover:text-(--text)"
          >
            <ChevronLeftIcon aria-hidden className="size-4" />
            Summary
          </button>
        </div>
        {phaseApproval}
        {groups.length === 0 ? (
          <div className="flex flex-col gap-1 px-3 py-4 text-muted-foreground">
            {refreshButton !== null ? (
              <div className="-mt-2 -me-1.5 flex justify-end">{refreshButton}</div>
            ) : null}
            <p>Nothing open.</p>
          </div>
        ) : (
          <div className="flex flex-col px-2 pb-3">
            {groups.map(({ group, statuses: members }, index) => (
              <section key={group} aria-labelledby={`${groupIdPrefix}-${group}`}>
                {/* The refresh icon rides the first heading's line: no header row of its own. */}
                <div className="group/heading flex min-h-[46px] items-center justify-between gap-1.5 ps-2.5 pe-1 pt-4 pb-1.5">
                  <h3
                    id={`${groupIdPrefix}-${group}`}
                    className="flex items-center gap-1.5 text-[13px] leading-[18px] font-normal text-(--text-2)"
                  >
                    {STATUS_GROUP_LABEL[group]}
                    <span className="tabular-nums">{members.length}</span>
                  </h3>
                  {index === 0 ? refreshButton : null}
                </div>
                <ul className="flex flex-col gap-px">
                  {members.map((status) => (
                    <StatusRow
                      key={status.id}
                      status={status}
                      project={project}
                      group={group}
                      now={now}
                      stall={stalls.get(status.id) ?? null}
                      expanded={expanded.has(status.id)}
                      onToggle={() => toggleRow(status.id)}
                      sending={isRecommendationPending({
                        status,
                        queue: queuedMessages,
                        sentKeys: props.sentRecommendations,
                      })}
                      automation={automationFor(status)}
                      liveAgents={(status.agents ?? []).flatMap((threadId) => {
                        const live = describeLiveAgent(threadsById.get(threadId) ?? null, now);
                        return live === null ? [] : [{ threadId, ...live }];
                      })}
                      onOpenThread={openThread}
                      linkedTasks={tasksForStatus(tasks, project.id, status.id)}
                      actions={props}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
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

function StatusRow(props: {
  readonly status: ProjectStatus;
  readonly project: EnvironmentProject;
  readonly group: StatusGroup;
  readonly now: number;
  readonly stall: StatusStall | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly sending: boolean;
  readonly automation: { pending: boolean; setEnabled: (enabled: boolean) => void };
  readonly liveAgents: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly label: string;
    readonly description: string;
    readonly tone: "working" | "attention" | "idle";
  }>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly linkedTasks: ReadonlyArray<Task>;
  readonly actions: ProjectStatusActions;
}) {
  const { status, group, now, stall, expanded, actions } = props;
  const detailsId = useId();
  // Stale only means something for work still expected to move.
  const stale =
    (group === "decide" || group === "in-progress") && isStatusStale(status.updatedAt, now);
  const decision = status.decision;
  // Other answers the decision. The header icon asks about the workstream.
  const placement = statusReplyPlacement(status, group);
  const asking = placement === "question" && decision !== undefined;
  const answered = placement === "answered" ? decision : undefined;
  const questionIcon = group === "decide" || group === "your-move";
  const headerReply = placement === "header" || questionIcon;
  return (
    <li
      className={cn(
        "group/row rounded-(--r-row)",
        asking && "surface-card my-1 rounded-card px-4 py-3.5",
      )}
    >
      <div className="flex min-w-0 items-start">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-(--r-row) text-start hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            asking ? "p-0" : group === "decide" ? "px-2.5 py-(--status-pad)" : "px-2.5 py-1.5",
          )}
          onClick={props.onToggle}
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 text-(length:--fs-status) leading-5",
                asking
                  ? "font-semibold"
                  : group === "decide"
                    ? "font-medium"
                    : group === "in-progress"
                      ? statusTextClasses.Working
                      : statusTextClasses.Queued,
                expanded ? "break-words" : "truncate",
              )}
            >
              {status.title}
            </span>
            {group === "decide" || group === "your-move" ? (
              <DecisionAge openedAt={statusKindSince(status)} now={now} />
            ) : null}
            {stall !== null ? (
              <span className="shrink-0 rounded-sm bg-destructive/10 px-1 py-px font-medium text-[0.6875rem] text-destructive-foreground">
                Stalled
              </span>
            ) : null}
            {stale ? <span className="text-xs text-(--text-3)">Stale</span> : null}
            {group === "in-progress" &&
            stall === null &&
            props.liveAgents.some((agent) => agent.tone === "working") ? (
              <span role="img" aria-label="Working" className="dot-working mx-px shrink-0" />
            ) : null}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "hidden size-3.5 shrink-0 text-(--text-3) transition-transform group-hover/row:block group-focus-within/row:block [@media(hover:none)]:block",
                expanded && "block rotate-90",
              )}
            />
          </span>
          {expanded || (!asking && group === "decide") ? (
            <span
              className={cn(
                "block w-full text-(length:--fs-secondary) leading-(--lh-secondary) text-(--text-3)",
                expanded ? "break-words" : "truncate",
              )}
            >
              {status.summary}
            </span>
          ) : null}
          {stall !== null ? (
            <span className="block w-full truncate ps-3.5 pe-5.5 text-destructive-foreground text-xs">
              {stall.reason}. The coordinator was asked to update it.
            </span>
          ) : null}
        </button>
        {headerReply ? (
          <div
            className={
              placement === "header" ? undefined : "relative flex h-0 items-center self-center"
            }
          >
            <StatusRowReply
              title={status.title}
              onReply={() =>
                questionIcon
                  ? actions.onQuestion(status)
                  : actions.onReply(headerReplyTarget(status))
              }
            />
          </div>
        ) : null}
      </div>
      {group === "waiting" ? (
        <p className="px-2.5 pb-1.5 text-xs text-warning-foreground">
          {status.waitingOn ?? status.summary} ·{" "}
          {formatStatusAgeShort(statusKindSince(status), now)}
        </p>
      ) : null}
      {group === "your-move" ? (
        <div className="space-y-2 px-2.5 pb-2">
          <p className="text-sm text-muted-foreground">{status.action ?? status.summary}</p>
          <YourMoveActions
            environmentId={props.project.environmentId}
            projectId={props.project.id}
            coordinatorThreadId={props.project.assistant!.coordinatorThreadId}
            status={status}
          />
        </div>
      ) : null}
      {props.linkedTasks.length > 0 ? (
        <ul
          aria-label={`Tasks linked to ${status.title}`}
          className="flex flex-col gap-0.5 px-2.5 pb-2"
        >
          {props.linkedTasks.map((task) => (
            <li
              key={task.id}
              className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs"
            >
              <ListTodoIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{task.title}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {expanded ? (
        <StatusRowDetails
          id={detailsId}
          status={status}
          now={now}
          liveAgents={props.liveAgents}
          onOpenThread={props.onOpenThread}
          automation={props.automation}
          className={asking ? "pt-2" : "px-2.5 pb-3"}
        >
          {stale || stall !== null ? (
            <div>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => actions.onAskForUpdate(status)}
              >
                Ask for update
              </Button>
            </div>
          ) : null}
        </StatusRowDetails>
      ) : null}
      {asking ? (
        <div className="flex flex-col gap-2.5 pt-2.5">
          <p
            className={cn(
              "text-(length:--fs-status) leading-5 text-(--text-2)",
              // Older, longer questions clamp until the row is expanded.
              !expanded && decision.question.length > PROJECT_STATUS_QUESTION_MAX && "line-clamp-2",
            )}
          >
            {decision.question}
          </p>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {/* An action for an open question: never a check or a past tense. */}
            <Button
              type="button"
              size="xs"
              className="h-8 max-w-full rounded-pill px-3.5 text-[13px]"
              disabled={props.sending}
              aria-label={`${recommendationButtonLabel(decision)}, the recommended answer to ${status.title}`}
              onClick={() => actions.onGoWithRecommendation(status)}
            >
              <span className="truncate">
                {props.sending ? "Sending..." : recommendationButtonLabel(decision)}
              </span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-8 rounded-pill px-2.5 text-[13px] text-(--text-2)"
              aria-label={`Other answer to ${status.title}`}
              onClick={() => actions.onReply(status)}
            >
              Other
            </Button>
          </div>
        </div>
      ) : answered !== undefined ? (
        <div className="flex flex-col gap-2 ps-6.5 pe-3 pb-3">
          <p className="text-muted-foreground text-sm">{answered.question}</p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-muted-foreground text-xs">
              <span className="font-medium text-foreground">{answeredLabel(answered)}</span>{" "}
              {formatStatusAge(answered.answeredAt!, now)}. Waiting on the coordinator.
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-7 px-3 text-(length:--fs-secondary) text-(--text-2)"
              aria-label={`Reply to ${status.title}`}
              onClick={() => actions.onReply(status)}
            >
              Reply
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
