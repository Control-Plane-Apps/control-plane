import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  assistantSummaryMemoriesLabel,
  assistantSummarySections,
  assistantSummaryUnreachableLine,
  assistantSummaryYourMove,
} from "@t3tools/client-runtime/state/assistantSummary";
import {
  summaryAgeShort,
  summaryDecisionCountAcrossProjects,
  summaryDecisionQueueAcrossProjects,
  summaryWorking,
} from "@t3tools/client-runtime/state/projectSummary";
import {
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard as StatusBoard,
  countStatusesNeedingUser,
  statusKindSince,
  type ProjectStatus,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import { useComposerHandleContext } from "~/composerHandleContext";
import { MemoryIcon } from "~/icons";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectMark } from "../ProjectMark";
import { setComposerReply } from "../chat/composerReplyContext";
import { useDecisionRound } from "../status/useDecisionRound";
import { useDecisionRequest } from "../quiet/decisionRequest";
import { DecisionDeck } from "../status/DecisionDeck";
import { useMinuteNow } from "../status/ProjectStatusPanel";
import {
  MakeDecisionsButton,
  SummaryMeta,
  SummaryRow,
  SummarySection,
} from "../status/ProjectSummary";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import {
  PageBody,
  PageHeading,
  SummaryInlineBack,
  summaryPillClassName,
  useSummaryPages,
} from "../status/SummaryPages";
import { statusQuestionTagFor } from "../status/statusReplyStore";
import { decisionEntryKey, useDecisionEntryActions } from "../status/useAllProjectDecisions";
import { YourMoveActions } from "../status/YourMoveActions";
import { ScrollArea } from "../ui/scroll-area";
import { type AssistantSummaryRequest, useAssistantOverviewStore } from "./assistantOverviewStore";
import { AssistantTodayTasks, useAssistantTodayTaskCount } from "./AssistantTodayTasks";
import { useAssistantHomeEnvironment } from "./useAssistant";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";

// Fork-owned. Summary on the Assistant, its one panel: Make decisions across
// every Project, today's tasks, your moves (memories to review last), then
// each Project with how much is working; a Project opens its coordinator with
// its own Summary. Sections with nothing in them are left out, heading and
// all. A your move row opens its own page; the panel title leads back.

const boardKey = (board: Pick<StatusBoard, "environmentId" | "projectId">) =>
  `${board.environmentId}:${board.projectId}`;

const moveKey = (board: StatusBoard, status: ProjectStatus) =>
  JSON.stringify([board.environmentId, board.projectId, status.id]);

type Move = { readonly board: StatusBoard; readonly status: ProjectStatus };

export function AssistantStatusBoard(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly state: AssistantNeedsYouState;
  /** The Assistant thread whose panel shows this, for the title's way back. */
  readonly threadKey: string | null;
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

  const todayCount = useAssistantTodayTaskCount();

  const pages = useSummaryPages(props.threadKey);
  const selected = useDecisionRequest((state) =>
    state?.threadKey === props.threadKey ? state : null,
  );
  useEffect(() => {
    if (selected && pages.page !== null) pages.open(null);
  }, [selected, pages]);
  const [decisionsStart, setDecisionsStart] = useState(0);

  // Older links (the Assistant's home) open this tab on a Project: bring it into view.
  const focusKey = useAssistantOverviewStore((state) => state.statusProjectKey);
  useEffect(() => {
    if (focusKey === null) return;
    document
      .querySelector(`[data-summary-project="${CSS.escape(focusKey)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusKey]);
  // The Assistant's home asks for Make decisions or one of your moves.
  // Each request is handled once while rendering, then cleared from the store.
  const request = useAssistantOverviewStore((state) => state.summaryRequest);
  const [handledRequest, setHandledRequest] = useState<AssistantSummaryRequest | null>(null);
  if (request !== null && request !== handledRequest) {
    setHandledRequest(request);
    if (request.kind === "decisions") {
      pages.open(null);
      setDecisionsStart((count) => count + 1);
    } else {
      pages.open({ kind: "item", statusId: request.key });
    }
  }
  useEffect(() => {
    if (request !== null) useAssistantOverviewStore.getState().requestSummary(null);
  }, [request]);

  const navigate = useNavigate();
  const openProjectSummary = (board: StatusBoard) => {
    const ref = scopeThreadRef(board.environmentId, board.coordinatorThreadId);
    useRightPanelStore.getState().open(ref, "status");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
  const supportsActions = (board: StatusBoard) =>
    props.state.machines.find((machine) => machine.environmentId === board.environmentId)
      ?.statusActions;

  // Ask about this tags the item: in its coordinator's composer when that
  // machine is connected here, else in the Assistant's for it to relay.
  const composer = useComposerHandleContext();
  const askAbout = ({ board, status }: Move): (() => void) | null => {
    if (liveEnvironmentIds.has(board.environmentId) && !board.stale)
      return () => {
        const ref = scopeThreadRef(board.environmentId, board.coordinatorThreadId);
        setComposerReply(scopedThreadKey(ref), {
          kind: "status",
          tag: statusQuestionTagFor(status),
        });
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
      };
    const relays =
      !board.stale &&
      props.threadKey !== null &&
      props.state.machines.some(
        (machine) => machine.environmentId === board.environmentId && machine.statusQuestions,
      );
    if (!relays) return null;
    return () => {
      setComposerReply(props.threadKey!, {
        kind: "status",
        tag: statusQuestionTagFor(status, board),
      });
      composer?.current?.focusAtEnd();
    };
  };

  const home = useAssistantHomeEnvironment();
  const unreachable = assistantSummaryUnreachableLine(
    unreachableMachineLabels(props.state, home?.serverConfig?.environment?.label ?? home?.label),
  );

  const moves: ReadonlyArray<Move> = props.state.moves;
  const memories = props.memoryInbox?.count ?? 0;
  const yourMove = assistantSummaryYourMove(moves, memories);
  const sections = assistantSummarySections({
    decisions: summaryDecisionCountAcrossProjects(ordered),
    today: props.tasks ? todayCount : 0,
    yourMove: yourMove.length,
    projects: ordered.length,
  });

  const page = pages.page;
  const openMove =
    page?.kind === "item"
      ? (moves.find(({ board, status }) => moveKey(board, status) === page.statusId) ?? null)
      : null;
  const pageMissing = pages.page !== null && openMove === null;
  useEffect(() => {
    if (pageMissing) pages.open(null);
  }, [pageMissing, pages]);

  if (props.state.loading && ordered.length === 0 && unreachable === null) return null;

  return (
    <section
      aria-label="Summary"
      className="flex h-full min-h-0 flex-col text-sm"
      data-testid="assistant-status-board"
    >
      <ScrollArea className="min-h-0 flex-1">
        {openMove !== null ? (
          <>
            {pages.inlineBack && pages.backLabel !== null ? (
              <SummaryInlineBack label={pages.backLabel} onBack={pages.back} />
            ) : null}
            <PageBody>
              <PageHeading
                title={openMove.status.title}
                text={openMove.status.action ?? openMove.status.summary}
              />
              <YourMoveActions
                environmentId={openMove.board.environmentId}
                projectId={openMove.board.projectId}
                coordinatorThreadId={openMove.board.coordinatorThreadId}
                status={openMove.status}
                peerSupportsActions={supportsActions(openMove.board)}
                machineLabel={openMove.board.machineLabel}
                stale={openMove.board.stale}
                onChanged={props.state.refresh}
                variant="page"
              />
              {askAbout(openMove) ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className={cn(
                      summaryPillClassName,
                      "bg-(--surface-3) text-(--text) hover:bg-(--hover)",
                    )}
                    onClick={askAbout(openMove)!}
                  >
                    Ask about this
                  </button>
                </div>
              ) : null}
            </PageBody>
          </>
        ) : (
          <div className="flex flex-col gap-5 px-5 pt-2 pb-5 text-[13px] leading-5">
            {unreachable !== null ? (
              <p role="status" className="m-0 text-(--text-3)">
                {unreachable}
              </p>
            ) : null}
            <AllProjectDecisions
              threadKey={props.threadKey}
              boards={ordered}
              liveEnvironmentIds={liveEnvironmentIds}
              startSignal={decisionsStart}
            />
            {sections.includes("today") && props.tasks ? (
              <AssistantTodayTasks onOpenTasks={props.tasks.onOpen} />
            ) : null}
            {sections.includes("your-move") ? (
              <SummarySection title="Your move" count={yourMove.length}>
                {yourMove.map((row) =>
                  row.kind === "move" ? (
                    <SummaryRow
                      key={moveKey(row.move.board, row.move.status)}
                      onClick={() =>
                        pages.open({
                          kind: "item",
                          statusId: moveKey(row.move.board, row.move.status),
                        })
                      }
                    >
                      <ProjectMark
                        project={{
                          id: row.move.board.projectId,
                          title: row.move.board.projectTitle,
                          mark: row.move.board.mark,
                        }}
                        className="size-[17px] shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate">{row.move.status.title}</span>
                      <SummaryMeta>
                        {summaryAgeShort(statusKindSince(row.move.status), now)}
                      </SummaryMeta>
                    </SummaryRow>
                  ) : (
                    <SummaryRow key="memories" onClick={props.memoryInbox?.onOpen}>
                      <span className="flex w-[17px] shrink-0 justify-center text-(--text-2)">
                        <MemoryIcon aria-hidden className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {assistantSummaryMemoriesLabel(row.count)}
                      </span>
                    </SummaryRow>
                  ),
                )}
              </SummarySection>
            ) : null}
            {sections.includes("projects") ? (
              <SummarySection title="Projects">
                {ordered.map((board) => {
                  const key = boardKey(board);
                  const working = summaryWorking(board.statuses).length;
                  const local = localProjects.has(key);
                  return (
                    <div key={key} data-summary-project={key}>
                      <SummaryRow onClick={local ? () => openProjectSummary(board) : undefined}>
                        <ProjectMark
                          project={{
                            id: board.projectId,
                            title: board.projectTitle,
                            mark: board.mark,
                          }}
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
            ) : null}
          </div>
        )}
      </ScrollArea>
    </section>
  );
}

/**
 * Machines whose items may be missing: those the home server can't reach,
 * the machine of any Project only seen as a last known copy, or the home
 * server itself when the Summary query failed. A machine this client reaches
 * directly is never named. Matches the phone's summaryUnreachableLabels.
 */
export function unreachableMachineLabels(
  state: Pick<AssistantNeedsYouState, "boards" | "failed" | "liveEnvironmentIds" | "machines">,
  homeLabel: string | undefined,
): ReadonlyArray<string> {
  const labels = [
    ...state.machines
      .filter(
        (machine) =>
          machine.state !== "online" && !state.liveEnvironmentIds.has(machine.environmentId),
      )
      .map((machine) => machine.label),
    ...state.boards
      .filter((board) => board.stale && !state.liveEnvironmentIds.has(board.environmentId))
      .map((board) => board.machineLabel),
  ];
  if (state.failed && labels.length === 0) return [homeLabel ?? ""];
  return labels;
}

/** Make decisions for the Assistant: every Project's questions, none of them its own. */
function AllProjectDecisions(props: {
  readonly threadKey: string | null;
  readonly boards: ReadonlyArray<StatusBoard>;
  readonly liveEnvironmentIds: ReadonlySet<StatusBoard["environmentId"]>;
  /** Bumped to start a round from elsewhere (the Assistant's home). */
  readonly startSignal: number;
}) {
  const actions = useDecisionEntryActions(props.liveEnvironmentIds);
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());
  const decisions = useDecisionRound({
    threadKey: props.threadKey,
    showSummary: () => {},
    entries: summaryDecisionQueueAcrossProjects(props.boards),
    isPending: (entry) => sent.has(decisionEntryKey(entry)),
  });
  const [startSignal, setStartSignal] = useState(props.startSignal);
  if (startSignal !== props.startSignal) {
    setStartSignal(props.startSignal);
    if (!decisions.open) decisions.toggle();
  }
  const current = decisions.current;
  const answer = async (entry: AssistantNeedsYouEntry, label: string) => {
    const key = decisionEntryKey(entry);
    setSent((existing) => new Set(existing).add(key));
    decisions.answered(key);
    if (await actions.answer(entry, label)) return;
    decisions.deliveryFailed(entry);
    setSent((existing) => {
      const next = new Set(existing);
      next.delete(key);
      return next;
    });
  };
  return (
    <>
      <MakeDecisionsButton
        count={decisions.count}
        open={current !== null}
        onToggle={decisions.toggle}
      />
      {decisions.failed && (
        <p role="alert" className="p-3 text-sm">
          Could not deliver your answer to “{decisions.failed}” Check the connection and reopen the
          question.
        </p>
      )}
      {decisions.changed && (
        <p role="status">
          That question changed or is no longer available. Check Summary before answering.
        </p>
      )}
      {current !== null ? (
        <DecisionDeck
          status={current.status}
          project={{ id: current.projectId, title: current.projectTitle, mark: current.mark }}
          focusRequest={decisions.focusRequest}
          position={decisions.position}
          total={decisions.total}
          sending={false}
          disabled={current.stale}
          onAnswer={(status, second) =>
            void answer(
              current,
              second && status.decision?.secondAnswer
                ? status.decision.secondAnswer
                : recommendationButtonLabel(status.decision!),
            )
          }
          onOther={() => actions.other(current)}
          onClose={decisions.close}
          inPanelClassName="pt-3"
        />
      ) : null}
    </>
  );
}
