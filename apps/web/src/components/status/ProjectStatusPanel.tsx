import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  answeredLabel,
  isAutoAcceptArmed,
  isStatusAutoHidden,
  PROJECT_STATUS_QUESTION_MAX,
  type ProjectStatus,
  type ScopedThreadRef,
  statusStallMinutesOf,
  type StatusStall,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { tasksForStatus } from "@t3tools/client-runtime/state/projects";
import type { Task } from "@t3tools/contracts";
import { ChevronRightIcon, CircleCheckIcon, ListTodoIcon, ReplyIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useServerConfigs, useThreadShellsForProjectRefs } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { statusTextClasses } from "../ui/status-pill";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { DecisionAge } from "./DecisionAge";
import { checkOffStatusRows } from "./checkOffStatusRows";
import {
  DECLINE_RECOMMENDATION,
  STATUS_GROUP_LABEL,
  canToggleAutoAccept,
  decisionKey,
  describeDecisionDeadline,
  describeLiveAgent,
  formatDeadlineShort,
  formatStatusAge,
  isRecommendationPending,
  groupProjectStatuses,
  isStatusStale,
  recommendationButtonLabel,
  showsFullRecommendation,
  headerReplyTarget,
  statusReplyPlacement,
  statusStallFor,
  type StatusGroup,
} from "./projectStatus.logic";
import { StatusRefreshButton } from "./StatusRefreshButton";
import { useStatusRefresh } from "./useStatusRefresh";
import { useQueuedMessages } from "../../queuedMessageStore";
import { useTasks } from "../../state/tasks";
import { useTaskActions } from "../tasks/useTaskActions";

const MINUTE_MS = 60_000;

export interface ProjectStatusActions {
  /** Puts a "Re: <title>" tag on the coordinator's composer, keeping its draft. */
  readonly onReply: (status: ProjectStatus) => void;
  /** The same tag, with a short question when the draft is empty. */
  readonly onAskForUpdate: (status: ProjectStatus) => void;
  /** Sends the recommendation through the composer's normal send path. */
  readonly onGoWithRecommendation: (status: ProjectStatus) => void;
  readonly onDecline: (status: ProjectStatus) => void;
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
  const hiddenRows = (project.assistant?.statuses ?? []).filter(
    (status) => status.dismissedAt !== undefined || isStatusAutoHidden(status, now),
  );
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
  const groups = useMemo(
    () => groupProjectStatuses(project.assistant?.statuses ?? [], new Set(stalls.keys()), now),
    [project.assistant?.statuses, stalls, now],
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
  const { environmentId: taskEnvironmentId, tasks } = useTasks();
  const taskActions = useTaskActions(taskEnvironmentId);
  const automateStatus = useAtomCommand(projectEnvironment.automateStatus, {
    reportFailure: false,
  });
  // Toggles in flight, by decision version, so a second click waits for the first.
  const [automating, setAutomating] = useState<ReadonlySet<string>>(() => new Set());
  const setAutoAccept = async (status: ProjectStatus, enabled: boolean) => {
    const decision = status.decision;
    if (decision === undefined) return;
    const key = decisionKey(status, decision);
    setAutomating((current) => new Set(current).add(key));
    const result = await automateStatus({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        statusId: status.id,
        openedAt: decision.openedAt,
        enabled,
      },
    });
    setAutomating((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: `Could not change ${status.title}`,
      description:
        error instanceof Error
          ? error.message
          : "The decision changed since you saw it. Review it and try again.",
    });
  };
  const dismissStatusCommand = useAtomCommand(projectEnvironment.dismissStatus, {
    reportFailure: false,
  });
  // Rows being checked off or restored, by workstream id.
  const pendingDismissals = useRef(new Set<string>());
  const [dismissing, setDismissing] = useState<ReadonlySet<string>>(() => new Set());
  const dismissalKey = (status: ProjectStatus) =>
    JSON.stringify([project.environmentId, project.id, status.id]);
  const setDismissed = async (status: ProjectStatus, dismissed: boolean): Promise<boolean> => {
    const pending = pendingDismissals.current;
    const key = dismissalKey(status);
    if (pending.has(key)) return false;
    pending.add(key);
    setDismissing(new Set(pending));
    const result = await dismissStatusCommand({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        statusId: status.id,
        updatedAt: status.updatedAt,
        dismissed,
      },
    });
    pending.delete(key);
    setDismissing(new Set(pending));
    if (result._tag === "Success") return true;
    if (isAtomCommandInterrupted(result)) return false;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: dismissed
        ? `Could not check off ${status.title}`
        : `Could not restore ${status.title}`,
      description:
        error instanceof Error
          ? error.message
          : "The workstream changed since you saw it. Review it and try again.",
    });
    return false;
  };
  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(project.environmentId, threadId)),
    });

  // Expanded rows, by workstream id. Session only: a reopened panel starts collapsed.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleRow = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section aria-label="Status" className="flex h-full min-h-0 flex-col bg-(--surface) text-sm">
      <ScrollArea className="min-h-0 flex-1">
        {groups.length === 0 ? (
          <div className="flex flex-col gap-1 px-3 py-4 text-muted-foreground">
            {refreshButton !== null ? (
              <div className="-mt-2 -me-1.5 flex justify-end">{refreshButton}</div>
            ) : null}
            {hiddenRows.length > 0 ? (
              <p>Nothing open.</p>
            ) : (
              <>
                <p>No workstreams yet.</p>
                <p className="text-xs">
                  The coordinator keeps one line per workstream here as agents report in, and flags
                  anything that needs your call.
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col px-2 pb-3">
            {groups.map(({ group, statuses: members }, index) => (
              <section key={group} aria-labelledby={`${groupIdPrefix}-${group}`}>
                {/* The refresh icon rides the first heading's line: no header row of its own. */}
                <div className="group/heading flex min-h-[46px] items-center justify-between gap-1.5 ps-2.5 pe-1 pt-4 pb-1.5">
                  <h3
                    id={`${groupIdPrefix}-${group}`}
                    className="flex items-center gap-1.5 text-(length:--fs-secondary) font-semibold leading-(--lh-secondary) text-(--text)"
                  >
                    {STATUS_GROUP_LABEL[group]}
                    <span
                      className={cn(
                        "font-medium tabular-nums",
                        group === "needs-you" ? "text-(--you-text)" : "text-(--text-3)",
                      )}
                    >
                      {members.length}
                    </span>
                  </h3>
                  {group === "done" ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label="Clear all done"
                            className="ms-auto text-muted-foreground opacity-0 hover:text-foreground group-hover/heading:opacity-100 group-focus-within/heading:opacity-100 [@media(hover:none)]:opacity-100"
                            disabled={members.some((status) =>
                              dismissing.has(dismissalKey(status)),
                            )}
                            onClick={() => void checkOffStatusRows(members, setDismissed)}
                          >
                            <CircleCheckIcon />
                          </Button>
                        }
                      />
                      <TooltipPopup side="bottom">Clear all done</TooltipPopup>
                    </Tooltip>
                  ) : null}
                  {index === 0 ? refreshButton : null}
                </div>
                <ul className="flex flex-col gap-px">
                  {members.map((status) => (
                    <StatusRow
                      key={status.id}
                      status={status}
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
                      automating={
                        status.decision !== undefined &&
                        automating.has(decisionKey(status, status.decision))
                      }
                      onSetAutoAccept={(enabled) => void setAutoAccept(status, enabled)}
                      liveAgents={(status.agents ?? []).flatMap((threadId) => {
                        const live = describeLiveAgent(threadsById.get(threadId) ?? null, now);
                        return live === null ? [] : [{ threadId, ...live }];
                      })}
                      onOpenThread={openThread}
                      dismissing={dismissing.has(dismissalKey(status))}
                      onCheckOff={() => void checkOffStatusRows([status], setDismissed)}
                      linkedTasks={tasksForStatus(tasks, project.id, status.id)}
                      onCompleteTask={(task) => void taskActions.setCompleted(task, true)}
                      actions={props}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
        {hiddenRows.length > 0 ? (
          <details className="mx-4 mb-3 text-xs text-(--text-3)">
            <summary className="cursor-pointer">Hidden workstreams ({hiddenRows.length})</summary>
            <ul className="mt-2 space-y-1.5">
              {hiddenRows.map((status) => (
                <li key={status.id}>{status.title}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </ScrollArea>
    </section>
  );
}

function StatusRow(props: {
  readonly status: ProjectStatus;
  readonly group: StatusGroup;
  readonly now: number;
  readonly stall: StatusStall | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly sending: boolean;
  readonly automating: boolean;
  readonly onSetAutoAccept: (enabled: boolean) => void;
  readonly liveAgents: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly label: string;
    readonly tone: "working" | "attention" | "idle";
  }>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly dismissing: boolean;
  readonly onCheckOff: () => void;
  readonly linkedTasks: ReadonlyArray<Task>;
  readonly onCompleteTask: (task: Task) => void;
  readonly actions: ProjectStatusActions;
}) {
  const { status, group, now, stall, expanded, actions } = props;
  const detailsId = useId();
  // Stale only means something for work still expected to move.
  const stale =
    (group === "needs-you" || group === "in-progress") && isStatusStale(status.updatedAt, now);
  const decision = status.decision;
  const deadline = decision === undefined ? null : describeDecisionDeadline(decision, now);
  // Rows showing a question offer Reply beside it; every other row gets a
  // compact one in its header, which names the workstream only.
  const placement = statusReplyPlacement(status, group);
  const asking = placement === "question" && decision !== undefined;
  const answered = placement === "answered" ? decision : undefined;
  const headerReply = placement === "header";
  return (
    <li
      className={cn(
        "group/row rounded-(--r-row)",
        asking && "my-0.5 rounded-(--r-panel) border border-(--border) bg-(--surface-2) p-3",
      )}
    >
      <div className="flex min-w-0 items-start">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-(--r-row) text-start hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            asking ? "p-0" : group === "needs-you" ? "px-2.5 py-(--status-pad)" : "px-2.5 py-1.5",
          )}
          onClick={props.onToggle}
        >
          <span className="flex w-full min-w-0 items-center gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 text-(length:--fs-status) leading-5",
                asking
                  ? "font-semibold"
                  : group === "needs-you"
                    ? "font-medium"
                    : group === "in-progress"
                      ? statusTextClasses.Working
                      : statusTextClasses.Queued,
                expanded ? "break-words" : "truncate",
              )}
            >
              {status.title}
            </span>
            {group === "needs-you" ? (
              <DecisionAge openedAt={decision?.openedAt ?? status.updatedAt} now={now} />
            ) : null}
            {stall !== null ? (
              <span className="shrink-0 rounded-sm bg-destructive/10 px-1 py-px font-medium text-[0.6875rem] text-destructive-foreground">
                Stalled
              </span>
            ) : null}
            {stale ? <span className="text-xs text-(--text-3)">Stale</span> : null}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "hidden size-3.5 shrink-0 text-(--text-3) transition-transform group-hover/row:block group-focus-within/row:block [@media(hover:none)]:block",
                expanded && "block rotate-90",
              )}
            />
          </span>
          {expanded || (!asking && group === "needs-you") ? (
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
        {headerReply || group === "done" ? (
          <div className="mt-1 flex w-0 shrink-0 items-center gap-0.5 overflow-hidden group-hover/row:me-1 group-hover/row:w-auto group-focus-within/row:me-1 group-focus-within/row:w-auto [@media(hover:none)]:me-1 [@media(hover:none)]:w-auto">
            {headerReply ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={`Reply to ${status.title}`}
                title="Reply"
                onClick={() => actions.onReply(headerReplyTarget(status))}
              >
                <ReplyIcon />
              </Button>
            ) : null}
            {group === "done" ? (
              // Checked-off rows leave the panel; Undo in the toast brings them back.
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground"
                aria-label={`Check off ${status.title}`}
                title="Check off"
                disabled={props.dismissing}
                onClick={props.onCheckOff}
              >
                <CircleCheckIcon />
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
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
              {group === "done" ? (
                <>
                  <span aria-hidden>·</span>
                  <button
                    type="button"
                    className="shrink-0 cursor-pointer font-medium text-success-foreground hover:underline"
                    onClick={() => props.onCompleteTask(task)}
                  >
                    Complete task
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {expanded ? (
        <div
          id={detailsId}
          className={cn(
            "flex flex-col gap-1.5 text-(length:--fs-secondary) leading-(--lh-secondary) text-(--text-2)",
            asking ? "pt-2" : "px-2.5 pb-3",
          )}
        >
          {status.detail !== undefined ? <p>{status.detail}</p> : null}
          {decision?.why !== undefined ? <p>Why: {decision.why}</p> : null}
          {decision !== undefined && showsFullRecommendation(decision) ? (
            <p>Recommended: {decision.recommendation}</p>
          ) : null}
          <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
            {props.liveAgents.map((agent) => (
              <span key={agent.threadId} className="inline-flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  className={cn(
                    "inline-flex min-w-0 cursor-pointer items-center gap-1.5 underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none",
                    agent.tone === "working"
                      ? "text-info-foreground"
                      : agent.tone === "attention"
                        ? "text-warning-foreground"
                        : "text-muted-foreground",
                  )}
                  onClick={() => props.onOpenThread(agent.threadId)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      agent.tone === "working"
                        ? "bg-info"
                        : agent.tone === "attention"
                          ? "bg-warning"
                          : "bg-muted-foreground/40",
                    )}
                  />
                  <span className="truncate">{agent.label}</span>
                </button>
                <span aria-hidden>·</span>
              </span>
            ))}
            <span>updated {formatStatusAge(status.updatedAt, now)}</span>
            {deadline !== null ? (
              <>
                <span aria-hidden>·</span>
                <span
                  className={cn(
                    deadline.tone === "overdue"
                      ? "font-medium text-destructive-foreground"
                      : deadline.tone === "pending"
                        ? "text-warning-foreground"
                        : undefined,
                  )}
                >
                  {deadline.text}
                </span>
              </>
            ) : null}
          </p>
          {decision?.deadline !== undefined && canToggleAutoAccept(decision, now) ? (
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Switch
                size="sm"
                checked={isAutoAcceptArmed(decision)}
                disabled={props.automating}
                onCheckedChange={(checked) => props.onSetAutoAccept(checked)}
              />
              <span>
                Go with the recommendation if I don't reply by{" "}
                {formatDeadlineShort(decision.deadline, now)}
              </span>
            </label>
          ) : null}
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
        </div>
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
              className="h-7 max-w-full px-3 text-(length:--fs-secondary)"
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
              variant="outline"
              className="h-7 px-3 text-(length:--fs-secondary)"
              disabled={props.sending}
              aria-label={`Decline the recommended answer to ${status.title}`}
              onClick={() => actions.onDecline(status)}
            >
              {DECLINE_RECOMMENDATION}
            </Button>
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
