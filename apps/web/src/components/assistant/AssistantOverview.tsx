import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type AssistantNeedsYouItem } from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CheckIcon } from "lucide-react";
import { useState } from "react";

import { useComposerHandleContext } from "~/composerHandleContext";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AssistantStatusCard } from "./AssistantStatusCard";
import { recommendationButtonLabel } from "../status/projectStatus.logic";
import { setComposerReply } from "../chat/composerReplyContext";
import {
  remoteStatusReplyTagFor,
  statusQuestionTagFor,
  statusReplyTagFor,
  type StatusReplyTag,
} from "../status/statusReplyStore";
import { YourMoveActions } from "../status/YourMoveActions";
import { useMinuteNow } from "../status/ProjectStatusPanel";
import { Button } from "../ui/button";
import { AssistantTodayTasks } from "./AssistantTodayTasks";
import { useSendStatusDecision } from "./useAssistant";

import { RemoteDecisionActions, remoteDecisionSource } from "./AssistantRemoteNeedsYouRow";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";

// Today’s tasks and open inputs across the Assistant’s Projects.

export interface AssistantOverviewProps {
  readonly assistant: EnvironmentProject;
  readonly composerThreadId?: ThreadId;
  readonly needsYou: ReadonlyArray<AssistantNeedsYouEntry>;
  readonly needsYouStatus?: Pick<
    AssistantNeedsYouState,
    | "remoteBoardsNotice"
    | "moves"
    | "loading"
    | "failed"
    | "machines"
    | "refresh"
    | "liveEnvironmentIds"
  >;
  /** Today's tasks once the Tasks feature is available; null hides the row. */
  readonly tasksToday?: { readonly count: number; readonly onOpen: () => void } | null;
  /** Memory proposals waiting for Keep or Drop; hidden at zero. */
  readonly memoryInbox?: { readonly count: number; readonly onOpen: () => void } | null;
}

/** "3 memories waiting", a quiet link to Settings > Memory inbox. */
export function MemoryInboxPointer(props: { readonly count: number; readonly onOpen: () => void }) {
  if (props.count <= 0) return null;
  return (
    <button
      type="button"
      className="flex cursor-pointer items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
      onClick={props.onOpen}
      data-testid="assistant-memory-inbox"
    >
      <span className="font-medium text-foreground tabular-nums">{props.count}</span>
      {props.count === 1 ? "memory waiting" : "memories waiting"}
      <span className="flex-1" />
      <span className="font-medium">Keep or drop</span>
    </button>
  );
}

export function AssistantOverview(props: AssistantOverviewProps) {
  const { needsYou } = props;
  const composer = useComposerHandleContext();
  const navigate = useNavigate();
  const openRemote = (tag: StatusReplyTag) => {
    const id = props.composerThreadId ?? props.assistant.assistant?.coordinatorThreadId;
    if (!id) return;
    const key = scopedThreadKey(scopeThreadRef(props.assistant.environmentId, id));
    setComposerReply(key, { kind: "status", tag });
    composer?.current?.focusAtEnd();
  };
  const openQuestion = (
    owner: AssistantNeedsYouEntry | AssistantStatusBoard,
    status: ProjectStatus,
    direct: boolean,
  ) => {
    if (!direct) {
      openRemote(statusQuestionTagFor(status, owner));
      return;
    }
    const ref = scopeThreadRef(owner.environmentId, owner.coordinatorThreadId);
    setComposerReply(scopedThreadKey(ref), { kind: "status", tag: statusQuestionTagFor(status) });
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
  const supportsQuestions = (owner: AssistantNeedsYouEntry | AssistantStatusBoard) =>
    !owner.stale &&
    props.needsYouStatus?.machines.some(
      (machine) =>
        machine.environmentId === owner.environmentId && machine.statusQuestions === true,
    ) === true;
  const unavailableMachines =
    props.needsYouStatus?.machines.filter(
      (machine) =>
        machine.state !== "online" &&
        !props.needsYouStatus?.liveEnvironmentIds.has(machine.environmentId),
    ) ?? [];
  const now = useMinuteNow();
  return (
    <section
      aria-label="Overview"
      className="flex h-full min-h-0 flex-col gap-2.5 overflow-y-auto bg-sidebar px-4 pt-4 pb-4 [&>*]:shrink-0"
      data-testid="assistant-overview"
    >
      {props.tasksToday ? <AssistantTodayTasks onOpenTasks={props.tasksToday.onOpen} /> : null}
      {props.memoryInbox ? (
        <MemoryInboxPointer count={props.memoryInbox.count} onOpen={props.memoryInbox.onOpen} />
      ) : null}
      <h3 className="flex items-center gap-1.5 text-xs font-medium">
        Decide<span className="text-muted-foreground tabular-nums">{needsYou.length}</span>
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
              ])}
              now={now}
              item={item}
              onRemoteReply={() => openRemote(remoteStatusReplyTagFor(item))}
              onQuestion={(direct) => openQuestion(item, item.status, direct)}
              remoteQuestions={supportsQuestions(item)}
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
            <MoveCard
              key={JSON.stringify([board.environmentId, board.projectId, status.id])}
              board={board}
              status={status}
              now={now}
              direct={
                props.needsYouStatus!.liveEnvironmentIds.has(board.environmentId) && !board.stale
              }
              remoteQuestions={supportsQuestions(board)}
              onQuestion={(direct) => openQuestion(board, status, direct)}
              peerSupportsActions={
                props.needsYouStatus!.machines.find(
                  (machine) => machine.environmentId === board.environmentId,
                )?.statusActions
              }
              refresh={props.needsYouStatus!.refresh}
            />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          {props.needsYouStatus?.remoteBoardsNotice
            ? "No actions on the available boards."
            : "No actions waiting."}
        </p>
      )}
    </section>
  );
}

function MoveCard({
  board,
  status,
  now,
  direct,
  peerSupportsActions,
  remoteQuestions,
  onQuestion,
  refresh,
}: {
  board: AssistantStatusBoard;
  status: ProjectStatus;
  now: number;
  direct: boolean;
  peerSupportsActions: boolean | undefined;
  remoteQuestions: boolean;
  onQuestion: (direct: boolean) => void;
  refresh: () => void;
}) {
  return (
    <AssistantStatusCard
      source={board}
      status={status}
      direct={direct}
      now={now}
      ask={status.action ?? status.summary}
      {...(direct || remoteQuestions ? { onReply: () => onQuestion(direct) } : {})}
    >
      <YourMoveActions
        environmentId={board.environmentId}
        projectId={board.projectId}
        coordinatorThreadId={board.coordinatorThreadId}
        status={status}
        peerSupportsActions={peerSupportsActions}
        machineLabel={board.machineLabel}
        stale={board.stale}
        onChanged={refresh}
      />
    </AssistantStatusCard>
  );
}

function NeedsYouRow({
  item,
  first,
  now,
  live,
  onRemoteReply,
  onQuestion,
  remoteQuestions,
}: {
  onRemoteReply: () => void;
  onQuestion: (direct: boolean) => void;
  remoteQuestions: boolean;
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
  const direct =
    live &&
    project?.assistant?.coordinatorThreadId === item.coordinatorThreadId &&
    environment?.connection.phase === "connected" &&
    !item.stale;
  return (
    <AssistantStatusCard
      source={item}
      status={item.status}
      now={now}
      direct={direct}
      ask={item.status.decision.question}
      {...(!direct ? { machine: remoteDecisionSource(item) } : {})}
      {...(direct || remoteQuestions ? { onReply: () => onQuestion(direct) } : {})}
      first={first}
      decision
    >
      {direct ? (
        <ConnectedDecisionActions
          key={item.status.decision.openedAt}
          item={{ project, status: item.status }}
        />
      ) : (
        <RemoteDecisionActions
          key={item.status.decision.openedAt}
          item={item}
          onReply={onRemoteReply}
        />
      )}
    </AssistantStatusCard>
  );
}

function ConnectedDecisionActions({ item }: { item: AssistantNeedsYouItem<EnvironmentProject> }) {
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
  );
}
