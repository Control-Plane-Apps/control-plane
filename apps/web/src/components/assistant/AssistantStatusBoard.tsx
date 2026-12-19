import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard as StatusBoard,
  countStatusesNeedingUser,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import { useThreadShellsForProjectRefs } from "~/state/entities";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectMark } from "../ProjectMark";
import { DecisionDeck } from "../status/DecisionDeck";
import { MakeDecisionsButton, ProjectSummary } from "../status/ProjectSummary";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import { decisionEntryKey, useDecisionEntryActions } from "../status/useAllProjectDecisions";
import { ScrollArea } from "../ui/scroll-area";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";
import { summaryDecisionQueueAcrossProjects } from "@t3tools/client-runtime/state/projectSummary";

// Fork-owned. The Summary tab in the Assistant: every Project at once, no
// picker. One "Make decisions" steps through all of their questions, each
// answered by its own coordinator, and each Project's Summary follows under
// its name, the Project with the most waiting on the user first.

const boardKey = (board: Pick<StatusBoard, "environmentId" | "projectId">) =>
  `${board.environmentId}:${board.projectId}`;

export function AssistantStatusBoard(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly state: AssistantNeedsYouState;
}) {
  const { boards, liveEnvironmentIds } = props.state;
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
    const byKey = new Map<string, EnvironmentProject>();
    for (const board of ordered) {
      if (!liveEnvironmentIds.has(board.environmentId)) continue;
      const project = props.projects.find(
        (item) => item.id === board.projectId && item.environmentId === board.environmentId,
      );
      if (project) byKey.set(boardKey(board), project);
    }
    return byKey;
  }, [liveEnvironmentIds, ordered, props.projects]);
  const projectRefs = useMemo(
    () =>
      [...localProjects.values()].map((project) =>
        scopeProjectRef(project.environmentId, project.id),
      ),
    [localProjects],
  );
  const threads = useThreadShellsForProjectRefs(projectRefs);
  const threadsByBoard = useMemo(() => {
    const byKey = new Map<string, (typeof threads)[number][]>();
    for (const thread of threads) {
      const key = boardKey({ environmentId: thread.environmentId, projectId: thread.projectId });
      const list = byKey.get(key);
      if (list) list.push(thread);
      else byKey.set(key, [thread]);
    }
    return byKey;
  }, [threads]);

  // Overview's rows open this tab on their Project: bring it into view.
  const focusKey = useAssistantOverviewStore((state) => state.statusProjectKey);
  useEffect(() => {
    if (focusKey === null) return;
    document
      .querySelector(`[data-summary-project="${CSS.escape(focusKey)}"]`)
      ?.scrollIntoView({ block: "start" });
  }, [focusKey]);

  const navigate = useNavigate();
  const openProjectBoard = (board: StatusBoard) => {
    const ref = scopeThreadRef(board.environmentId, board.coordinatorThreadId);
    useRightPanelStore.getState().open(ref, "status");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  if (ordered.length === 0) {
    return (
      <p className="px-3 py-4 text-sm text-muted-foreground">
        {props.state.remoteBoardsNotice ??
          "No Projects with a coordinator yet. Create one and its Status board shows here."}
      </p>
    );
  }

  return (
    <section
      aria-label="Summary"
      className="flex h-full min-h-0 flex-col bg-(--surface) text-sm"
      data-testid="assistant-status-board"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="px-5 pt-2">
          <AllProjectDecisions boards={ordered} liveEnvironmentIds={liveEnvironmentIds} />
        </div>
        {props.state.remoteBoardsNotice ? (
          <p role="status" className="px-5 pt-3 text-xs text-muted-foreground">
            {props.state.remoteBoardsNotice}
          </p>
        ) : null}
        {ordered.map((board) => {
          const key = boardKey(board);
          const local = localProjects.get(key);
          return (
            <div key={key} data-summary-project={key}>
              <div className="flex min-w-0 items-center gap-2 px-5 pt-4 text-[13px] leading-5 font-medium text-(--text)">
                <ProjectMark
                  project={{ id: board.projectId, title: board.projectTitle, mark: board.mark }}
                  className="size-4 shrink-0"
                />
                <span className="min-w-0 truncate">{board.projectTitle}</span>
                {local ? null : (
                  <span className="shrink-0 font-normal text-(--text-3)">
                    {board.machineLabel}
                    {board.stale ? " · last known" : ""}
                  </span>
                )}
              </div>
              <ProjectSummary
                statuses={board.statuses}
                coordinatorThreadId={board.coordinatorThreadId}
                threads={threadsByBoard.get(key) ?? []}
                {...(local ? { onOpenBoard: () => openProjectBoard(board) } : {})}
              />
            </div>
          );
        })}
      </ScrollArea>
    </section>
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
