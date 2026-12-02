import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type AssistantAskCard,
  type AssistantNeedsYouItem,
  pendingAskCards,
} from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  projectSourceLabel,
  type AssistantNeedsYouEntry,
  statusKindSince,
  type AssistantStatusBoard,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { useComposerHandleContext } from "~/composerHandleContext";
import { cn } from "~/lib/utils";
import { useProjects, useThreadShells } from "~/state/entities";
import { useTasks } from "~/state/tasks";
import { useEnvironment } from "~/state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AssistantProjectTag } from "./AssistantProjectTag";
import {
  formatStatusAge,
  groupProjectStatuses,
  recommendationButtonLabel,
} from "../status/projectStatus.logic";
import { setComposerReply } from "../chat/composerReplyContext";
import { remoteStatusReplyTagFor, statusReplyTagFor } from "../status/statusReplyStore";
import { YourMoveActions } from "../status/YourMoveActions";
import { DecisionAge } from "../status/DecisionAge";
import { useMinuteNow } from "../status/ProjectStatusPanel";
import { Button } from "../ui/button";
import { workingOnHandoffs } from "./workingOnHandoffs";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import { AssistantTodayTasks } from "./AssistantTodayTasks";
import { useSendStatusDecision } from "./useAssistant";

import { AssistantRemoteNeedsYouRow } from "./AssistantRemoteNeedsYouRow";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";

// Fork-owned. The Assistant's Overview right-panel tab: what needs the user
// across every Project, what the Assistant is working on, and today's tasks.
// Combines connected shell streams with the home server reach query.

export interface AssistantOverviewProps {
  readonly assistant: EnvironmentProject;
  readonly composerThreadId?: ThreadId;
  readonly needsYou: ReadonlyArray<AssistantNeedsYouEntry>;
  readonly needsYouStatus?: Pick<
    AssistantNeedsYouState,
    | "remoteBoardsNotice"
    | "boards"
    | "moves"
    | "loading"
    | "failed"
    | "machines"
    | "refresh"
    | "liveEnvironmentIds"
  >;
  readonly onOpenBoard?: (board: AssistantStatusBoard) => void;
  readonly asks: ReadonlyArray<AssistantAskCard>;
  /** Today's tasks once the Tasks feature is available; null hides the row. */
  readonly tasksToday?: { readonly count: number; readonly onOpen: () => void } | null;
}

export function AssistantOverview(props: AssistantOverviewProps) {
  const { needsYou } = props;
  const composer = useComposerHandleContext();
  const unavailableMachines =
    props.needsYouStatus?.machines.filter(
      (machine) =>
        machine.state !== "online" &&
        !props.needsYouStatus?.liveEnvironmentIds.has(machine.environmentId),
    ) ?? [];
  const now = useMinuteNow();
  const dismissedAskIds = useAssistantOverviewStore((state) => state.dismissedAskIds);
  const dismissAsk = useAssistantOverviewStore((state) => state.dismissAsk);
  const { tasks, environmentId: taskEnvironmentId } = useTasks();
  const projects = useProjects();
  const threads = useThreadShells();
  const handoffs = useMemo(
    () => workingOnHandoffs(tasks, taskEnvironmentId, projects, threads),
    [tasks, taskEnvironmentId, projects, threads],
  );
  const working = useMemo(() => {
    const waiting = pendingAskCards(props.asks, new Set(dismissedAskIds))
      .toReversed()
      .map((ask) => {
        const pending = ask.targets.filter((target) => target.answer === null);
        const who =
          pending.length === 1
            ? projectSourceLabel(
                pending[0]!.projectId === props.assistant.id ? props.assistant : pending[0]!,
                "coordinator",
              )
            : `${pending.length} coordinators`;
        return {
          key: `ask:${ask.askId}`,
          title: ask.title,
          detail: `Asked ${who} · ${formatStatusAge(ask.createdAt, now)}`,
          tone: "working" as const,
          askId: ask.askId,
          threadRef: null,
        };
      });
    return [...waiting, ...handoffs];
  }, [dismissedAskIds, handoffs, now, props.asks, props.assistant]);

  return (
    <section
      aria-label="Overview"
      className="flex h-full min-h-0 flex-col gap-2.5 overflow-y-auto bg-sidebar px-4 pt-4 pb-4 [&>*]:shrink-0"
      data-testid="assistant-overview"
    >
      {props.tasksToday ? <AssistantTodayTasks onOpenTasks={props.tasksToday.onOpen} /> : null}
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-warning-foreground">
        Decide<span className="font-normal opacity-80 tabular-nums">{needsYou.length}</span>
      </h3>
      {props.needsYouStatus?.loading && needsYou.length > 0 ? (
        <p role="status" className="text-xs text-muted-foreground">
          Checking other Projects…
        </p>
      ) : null}
      {props.needsYouStatus?.failed ? (
        <p role="status" className="text-xs text-muted-foreground">
          Could not refresh questions from the Assistant. Questions may be incomplete.{" "}
          <Button size="sm" variant="ghost" onClick={props.needsYouStatus.refresh}>
            Retry
          </Button>
        </p>
      ) : null}
      {unavailableMachines.map((machine) => (
        <p key={machine.environmentId} role="status" className="text-xs text-muted-foreground">
          Could not check {machine.label}.{" "}
          {machine.detail ?? "Showing last known questions, if available."}
        </p>
      ))}
      {needsYou.length === 0 ? (
        <p className="rounded-xl border border-border bg-card px-3.5 py-3 text-sm text-muted-foreground">
          {props.needsYouStatus?.loading
            ? "Checking your Projects…"
            : props.needsYouStatus?.failed || unavailableMachines.length > 0
              ? "Some Projects could not be checked."
              : "No decisions waiting."}
        </p>
      ) : (
        <ul className="overflow-hidden rounded-xl border border-border bg-card">
          {needsYou.map((item, index) => (
            <NeedsYouRow
              key={JSON.stringify([
                item.environmentId,
                item.projectId,
                item.status.id,
                item.coordinatorThreadId,
                item.status.decision.openedAt,
              ])}
              now={now}
              item={item}
              onRemoteReply={() => {
                const id = props.composerThreadId ?? props.assistant.assistant?.coordinatorThreadId;
                if (!id) return;
                const threadKey = scopedThreadKey(
                  scopeThreadRef(props.assistant.environmentId, id),
                );
                setComposerReply(threadKey, { kind: "status", tag: remoteStatusReplyTagFor(item) });
                composer?.current?.focusAtEnd();
              }}
              first={index === 0}
              live={props.needsYouStatus?.liveEnvironmentIds.has(item.environmentId) ?? false}
            />
          ))}
        </ul>
      )}

      <h3 className="mt-2 flex items-center gap-1.5 text-xs font-medium">
        Your move{" "}
        <span className="text-muted-foreground tabular-nums">
          {props.needsYouStatus?.moves.length ?? 0}
        </span>
      </h3>
      {props.needsYouStatus?.remoteBoardsNotice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {props.needsYouStatus.remoteBoardsNotice}
        </p>
      ) : null}
      {props.needsYouStatus?.moves.length ? (
        <ul className="divide-y overflow-hidden rounded-xl border border-border bg-card">
          {props.needsYouStatus.moves.map(({ board, status }) => (
            <li
              key={JSON.stringify([board.environmentId, board.projectId, status.id])}
              className="space-y-2 px-3.5 py-3"
            >
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <AssistantProjectTag
                  project={{ id: board.projectId, title: board.projectTitle, mark: board.mark }}
                />
                <span className="truncate font-medium text-foreground">{status.title}</span>
                <DecisionAge openedAt={statusKindSince(status)} now={now} />
              </div>
              <p className="text-sm">{status.action ?? status.summary}</p>
              <YourMoveActions
                environmentId={board.environmentId}
                projectId={board.projectId}
                coordinatorThreadId={board.coordinatorThreadId}
                status={status}
                machineLabel={board.machineLabel}
                peerSupportsActions={
                  props.needsYouStatus?.machines.find(
                    (m) => m.environmentId === board.environmentId,
                  )?.statusActions
                }
                stale={board.stale}
                onChanged={props.needsYouStatus!.refresh}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          {props.needsYouStatus?.remoteBoardsNotice
            ? "No actions on the available boards."
            : "No actions waiting."}
        </p>
      )}
      {props.needsYouStatus?.boards.length ? (
        <section className="mt-2" aria-label="Projects">
          <h3 className="mb-2 text-xs font-medium text-muted-foreground">Projects</h3>
          <ul className="divide-y rounded-xl border border-border bg-card">
            {props.needsYouStatus.boards.map((board) => {
              const groups = groupProjectStatuses(board.statuses);
              const count = (group: "in-progress" | "waiting" | "queued") =>
                groups.find((g) => g.group === group)?.statuses.length ?? 0;
              return (
                <li key={JSON.stringify([board.environmentId, board.projectId])}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-x-1.5 px-3 py-2.5 text-start text-xs text-muted-foreground hover:bg-muted"
                    onClick={() => props.onOpenBoard?.(board)}
                  >
                    <span className="font-medium text-foreground">{board.projectTitle}</span> ·{" "}
                    {count("in-progress")} moving ·{" "}
                    <span className={count("waiting") ? "text-warning-foreground" : undefined}>
                      {count("waiting")} waiting
                    </span>{" "}
                    · {count("queued")} queued <ChevronRightIcon className="ms-auto size-3" />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {working.length > 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-muted-foreground">
            Assistant activity ({working.length})
          </summary>
          <ul className="overflow-hidden rounded-xl border border-border bg-card">
            {working.map((entry, index) => (
              <li
                key={entry.key}
                className={cn(
                  "group/working flex gap-2.5 px-3.5 py-2.5",
                  index > 0 && "border-t border-border",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-1.5 size-1.5 shrink-0 rounded-full",
                    entry.tone === "working" ? "bg-info" : "bg-muted-foreground/45",
                  )}
                />
                <div className="min-w-0 flex-1">
                  {entry.threadRef !== null ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={buildThreadRouteParams(entry.threadRef)}
                      aria-label={`Open thread for ${entry.title}, ${entry.detail}`}
                      className="block truncate rounded-sm text-sm text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {entry.title}
                    </Link>
                  ) : (
                    <p className="truncate text-sm text-foreground">{entry.title}</p>
                  )}
                  <p className="truncate text-xs text-muted-foreground">{entry.detail}</p>
                </div>
                {entry.askId !== null ? (
                  // An ask that will never hear back (a coordinator archived, or
                  // an answer lost) can be cleared by hand; the card in the
                  // conversation keeps its history.
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    className="-me-1.5 shrink-0 text-muted-foreground opacity-0 group-hover/working:opacity-100 focus-visible:opacity-100 hover:text-foreground"
                    aria-label={`Dismiss "${entry.title}" from Working on`}
                    onClick={() => dismissAsk(entry.askId!)}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function NeedsYouRow({
  item,
  first,
  now,
  live,
  onRemoteReply,
}: {
  onRemoteReply: () => void;
  item: AssistantNeedsYouEntry;
  first: boolean;
  now: number;
  live: boolean;
}) {
  const environment = useEnvironment(item.environmentId);
  const projects = useProjects();
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === item.environmentId && candidate.id === item.projectId,
  );
  if (
    live &&
    project?.assistant?.coordinatorThreadId === item.coordinatorThreadId &&
    environment?.connection.phase === "connected" &&
    !item.stale
  ) {
    return <ConnectedNeedsYouRow item={{ project, status: item.status }} first={first} now={now} />;
  }
  return <AssistantRemoteNeedsYouRow item={item} first={first} now={now} onReply={onRemoteReply} />;
}

function ConnectedNeedsYouRow({
  item,
  first,
  now,
}: {
  now: number;
  item: AssistantNeedsYouItem<EnvironmentProject>;
  first: boolean;
}) {
  const navigate = useNavigate();
  const submitDecision = useSendStatusDecision();
  const { project, status } = item;
  const coordinatorId = project.assistant!.coordinatorThreadId;
  const coordinatorRef = scopeThreadRef(project.environmentId, coordinatorId);
  const [sent, setSent] = useState(false);
  const openCoordinator = (status: ProjectStatus) => {
    const key = scopedThreadKey(coordinatorRef);
    setComposerReply(key, { kind: "status", tag: statusReplyTagFor(status) });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(coordinatorRef),
    });
  };

  const accept = async () => {
    setSent(true);
    const ok = await submitDecision(project, status, recommendationButtonLabel(status.decision));
    if (!ok) setSent(false);
  };

  return (
    <li
      className={cn("px-3.5 py-3", !first && "border-t border-border")}
      data-testid="assistant-needs-you-row"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <AssistantProjectTag project={project} />
        <span className="truncate font-medium text-foreground">{status.title}</span>
        <DecisionAge openedAt={status.decision.openedAt} now={now} />
      </div>
      <p className="mt-1.5 mb-2 text-sm leading-snug text-foreground">{status.decision.question}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {/* An action for an open question; the check appears only once the user sent it. */}
        <Button
          size="sm"
          disabled={sent}
          aria-label={
            sent
              ? `Answer sent to ${status.title}`
              : `${recommendationButtonLabel(status.decision)}, the recommended answer to ${status.title}`
          }
          onClick={() => void accept()}
        >
          {sent ? <CheckIcon aria-hidden /> : null}
          {sent ? "You answered" : recommendationButtonLabel(status.decision)}
        </Button>
        <Button size="sm" variant="outline" onClick={() => openCoordinator(status)}>
          Other
        </Button>
        {sent ? null : (
          <span className="text-xs text-muted-foreground">Recommended · not answered yet</span>
        )}
      </div>
    </li>
  );
}
