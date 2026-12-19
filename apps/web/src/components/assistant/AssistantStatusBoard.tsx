import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  summaryAgeShort,
  summaryDecisionQueueAcrossProjects,
  summaryWorking,
} from "@t3tools/client-runtime/state/projectSummary";
import {
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard as StatusBoard,
  countStatusesNeedingUser,
  statusKindSince,
  type ProjectStatus,
  type Task,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { MemoryIcon } from "~/icons";
import { cn } from "../../lib/utils";
import { useTaskToday, useTasks } from "../../state/tasks";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectMark } from "../ProjectMark";
import { DecisionDeck } from "../status/DecisionDeck";
import { useMinuteNow } from "../status/ProjectStatusPanel";
import {
  MakeDecisionsButton,
  SummaryMeta,
  SummaryRow,
  SummarySection,
  ViewAllRow,
} from "../status/ProjectSummary";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import { decisionEntryKey, useDecisionEntryActions } from "../status/useAllProjectDecisions";
import { YourMoveActions } from "../status/YourMoveActions";
import { TaskCheckbox, useTaskCompletion } from "../tasks/TaskRow";
import { useTaskActions, type TaskActions } from "../tasks/useTaskActions";
import { ScrollArea } from "../ui/scroll-area";
import { railTodayTasks } from "./assistantRailTasks.logic";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";

// Fork-owned. Summary on the Assistant: what needs you across every Project.
// Make decisions, your moves, memories to review, today's tasks, then each
// Project with how much is working; a Project opens its own Summary.
// Sections with nothing in them are left out, heading and all.

const TODAY_TASKS_SHOWN = 5;

const boardKey = (board: Pick<StatusBoard, "environmentId" | "projectId">) =>
  `${board.environmentId}:${board.projectId}`;

export function AssistantStatusBoard(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly state: AssistantNeedsYouState;
  /** Today's tasks once the Tasks feature is available; null hides them. */
  readonly tasks?: { readonly onOpen: () => void } | null;
  /** Memory proposals waiting for Keep or Drop; hidden at zero. */
  readonly memoryInbox?: { readonly count: number; readonly onOpen: () => void } | null;
}) {
  const { boards, liveEnvironmentIds } = props.state;
  const now = useMinuteNow();
  const ordered = useMemo(
    () =>
      boards
        .map((board) => ({ board, waiting: countStatusesNeedingUser(board.statuses) }))
        .toSorted(
          (a, b) =>
            b.waiting - a.waiting || a.board.projectTitle.localeCompare(b.board.projectTitle),
        )
        .map(({ board }) => board),
    [boards],
  );
  const localProjects = useMemo(() => {
    const keys = new Set<string>();
    for (const board of ordered) {
      if (!liveEnvironmentIds.has(board.environmentId)) continue;
      if (
        props.projects.some(
          (item) => item.id === board.projectId && item.environmentId === board.environmentId,
        )
      )
        keys.add(boardKey(board));
    }
    return keys;
  }, [liveEnvironmentIds, ordered, props.projects]);

  // Older links (the Assistant's home) open this tab on a Project: bring it into view.
  const focusKey = useAssistantOverviewStore((state) => state.statusProjectKey);
  useEffect(() => {
    if (focusKey === null) return;
    document
      .querySelector(`[data-summary-project="${CSS.escape(focusKey)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusKey]);

  const navigate = useNavigate();
  const openProjectSummary = (board: StatusBoard) => {
    const ref = scopeThreadRef(board.environmentId, board.coordinatorThreadId);
    useRightPanelStore.getState().open(ref, "status");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
  const supportsActions = (board: StatusBoard) =>
    props.state.machines.find((machine) => machine.environmentId === board.environmentId)
      ?.statusActions;
  const [openMove, setOpenMove] = useState<string | null>(null);

  if (ordered.length === 0) {
    return (
      <p className="px-5 py-4 text-sm text-muted-foreground">
        {props.state.remoteBoardsNotice ??
          "No Projects with a coordinator yet. Create one and its Summary shows here."}
      </p>
    );
  }

  const moves = props.state.moves;
  const memories = props.memoryInbox?.count ?? 0;
  return (
    <section
      aria-label="Summary"
      className="flex h-full min-h-0 flex-col bg-(--surface) text-sm"
      data-testid="assistant-status-board"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 px-5 pt-2 pb-5 text-[13px] leading-5">
          <AllProjectDecisions boards={ordered} liveEnvironmentIds={liveEnvironmentIds} />
          {moves.length > 0 || memories > 0 ? (
            <SummarySection title="Your move" count={moves.length}>
              {moves.map(({ board, status }) => {
                const key = JSON.stringify([board.environmentId, board.projectId, status.id]);
                const expanded = openMove === key;
                return (
                  <MoveRow
                    key={key}
                    board={board}
                    status={status}
                    now={now}
                    expanded={expanded}
                    onToggle={() => setOpenMove(expanded ? null : key)}
                  >
                    <YourMoveActions
                      environmentId={board.environmentId}
                      projectId={board.projectId}
                      coordinatorThreadId={board.coordinatorThreadId}
                      status={status}
                      peerSupportsActions={supportsActions(board)}
                      machineLabel={board.machineLabel}
                      stale={board.stale}
                      onChanged={props.state.refresh}
                    />
                  </MoveRow>
                );
              })}
              {memories > 0 && props.memoryInbox ? (
                <SummaryRow onClick={props.memoryInbox.onOpen}>
                  <span className="flex w-[17px] shrink-0 justify-center text-(--text-2)">
                    <MemoryIcon aria-hidden className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    Review {memories} {memories === 1 ? "memory" : "memories"}
                  </span>
                </SummaryRow>
              ) : null}
            </SummarySection>
          ) : null}
          {props.tasks ? <TodaySection onOpenTasks={props.tasks.onOpen} /> : null}
          <SummarySection title="Projects">
            {ordered.map((board) => {
              const key = boardKey(board);
              const working = summaryWorking(board.statuses).length;
              const local = localProjects.has(key);
              return (
                <div key={key} data-summary-project={key}>
                  <SummaryRow onClick={local ? () => openProjectSummary(board) : undefined}>
                    <ProjectMark
                      project={{ id: board.projectId, title: board.projectTitle, mark: board.mark }}
                      className="size-[17px] shrink-0"
                    />
                    <span className="min-w-0 flex-1 truncate">{board.projectTitle}</span>
                    <SummaryMeta>
                      {[
                        local ? null : board.machineLabel,
                        board.stale ? "last known" : null,
                        working > 0 ? `${working} working` : null,
                      ]
                        .filter((part) => part !== null)
                        .join(" · ")}
                    </SummaryMeta>
                  </SummaryRow>
                </div>
              );
            })}
          </SummarySection>
          {props.state.remoteBoardsNotice ? (
            <p role="status" className="m-0 text-xs text-muted-foreground">
              {props.state.remoteBoardsNotice}
            </p>
          ) : null}
        </div>
      </ScrollArea>
    </section>
  );
}

/** One of your moves: a click opens what to do, with Done, the link and Add to Tasks. */
function MoveRow(props: {
  readonly board: StatusBoard;
  readonly status: ProjectStatus;
  readonly now: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  const { board, status } = props;
  return (
    <>
      <button
        type="button"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
        className="-mx-2 flex min-h-8 w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 rounded-row px-2 text-start text-(--text) hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <ProjectMark
          project={{ id: board.projectId, title: board.projectTitle, mark: board.mark }}
          className="size-[17px] shrink-0"
        />
        <span className={cn("min-w-0 flex-1 truncate", props.expanded && "font-medium")}>
          {status.title}
        </span>
        <SummaryMeta>{summaryAgeShort(statusKindSince(status), props.now)}</SummaryMeta>
      </button>
      {props.expanded ? (
        <div className="ps-[27px] pb-2.5">
          <p className="m-0 text-[13px] leading-[19px] text-pretty text-(--text-2)">
            {status.action ?? status.summary}
          </p>
          <div className="mt-2.5">{props.children}</div>
        </div>
      ) : null}
    </>
  );
}

/** Today's tasks, checked off in place; View all opens Tasks. */
function TodaySection(props: { readonly onOpenTasks: () => void }) {
  const today = useTaskToday();
  const { environmentId, tasks } = useTasks();
  const { setCompleted } = useTaskActions(environmentId);
  const { shown, total } = useMemo(
    () => railTodayTasks(tasks, today, TODAY_TASKS_SHOWN),
    [tasks, today],
  );
  if (total === 0) return null;
  return (
    <SummarySection title="Today" count={total}>
      <ul aria-label="Today's tasks" className="m-0 list-none p-0">
        {shown.map((task) => (
          <TodayTask key={task.id} task={task} setCompleted={setCompleted} />
        ))}
      </ul>
      {total > shown.length ? <ViewAllRow onClick={props.onOpenTasks} /> : null}
    </SummarySection>
  );
}

function TodayTask(props: {
  readonly task: Task;
  readonly setCompleted: TaskActions["setCompleted"];
}) {
  const { task } = props;
  const { completed, completing, toggleCompleted } = useTaskCompletion(task, props.setCompleted);
  return (
    <li data-task-id={task.id} className="flex min-h-8 min-w-0 items-center gap-2.5">
      <span className="flex w-[17px] shrink-0 justify-center">
        <TaskCheckbox
          checked={completed}
          completing={completing}
          label={`Complete ${task.title}`}
          onToggle={toggleCompleted}
        />
      </span>
      <Link
        to="/tasks/$view"
        params={{ view: "today" }}
        search={{ expand: task.id }}
        className={cn(
          "min-w-0 flex-1 truncate rounded-sm text-(--text) outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring",
          completed && "text-(--text-3) line-through",
          completing && "opacity-50",
        )}
      >
        {task.title}
      </Link>
    </li>
  );
}

/** Make decisions for the Assistant: every Project's questions, none of them its own. */
function AllProjectDecisions(props: {
  readonly boards: ReadonlyArray<StatusBoard>;
  readonly liveEnvironmentIds: ReadonlySet<StatusBoard["environmentId"]>;
}) {
  const actions = useDecisionEntryActions(props.liveEnvironmentIds);
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());
  const [round, setRound] = useState<{ readonly answered: number } | null>(null);
  const queue = summaryDecisionQueueAcrossProjects(props.boards).filter(
    (entry) => !sent.has(decisionEntryKey(entry)),
  );
  const current = round === null ? null : (queue[0] ?? null);
  const answer = async (entry: AssistantNeedsYouEntry, label: string) => {
    const key = decisionEntryKey(entry);
    setSent((existing) => new Set(existing).add(key));
    // The round ends with its last decision, so a later one does not reopen it.
    setRound((existing) =>
      existing === null || queue.length <= 1 ? null : { answered: existing.answered + 1 },
    );
    if (await actions.answer(entry, label)) return;
    setSent((existing) => {
      const next = new Set(existing);
      next.delete(key);
      return next;
    });
  };
  return (
    <>
      <MakeDecisionsButton
        count={queue.length}
        open={current !== null}
        onToggle={() => setRound((existing) => (existing === null ? { answered: 0 } : null))}
      />
      {current !== null && round !== null ? (
        <DecisionDeck
          status={current.status}
          project={{ id: current.projectId, title: current.projectTitle, mark: current.mark }}
          position={round.answered + 1}
          total={round.answered + queue.length}
          sending={false}
          disabled={current.stale}
          onAnswer={(status) => void answer(current, recommendationButtonLabel(status.decision!))}
          onOther={() => actions.other(current)}
          onClose={() => setRound(null)}
          inPanelClassName="pt-3"
        />
      ) : null}
    </>
  );
}
