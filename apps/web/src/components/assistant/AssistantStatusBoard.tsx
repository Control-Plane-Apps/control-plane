import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type AssistantStatusBoard as StatusBoard,
  type AssistantNeedsYouEntry,
  statusKindSince,
  countStatusesNeedingUser,
  type ProjectStatus,
  STATUS_REFRESH_PROMPT,
  statusStallMinutesOf,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { useServerConfigs, useThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { YourMoveActions } from "../status/YourMoveActions";
import { AssistantRemoteNeedsYouRow } from "./AssistantRemoteNeedsYouRow";
import type { AssistantNeedsYouState } from "./useAssistantNeedsYou";
import { ProjectStatusPanelContent, useMinuteNow } from "../status/ProjectStatusPanel";
import {
  groupProjectStatuses,
  STATUS_GROUP_LABEL,
  formatStatusAgeShort,
  recommendationButtonLabel,
  recommendationKey,
} from "../status/projectStatus.logic";
import { StatusRefreshButton } from "../status/StatusRefreshButton";
import { useStatusRefresh } from "../status/useStatusRefresh";
import { setComposerReply } from "../chat/composerReplyContext";
import { statusReplyTagFor } from "../status/statusReplyStore";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import { useSendStatusDecision, useSendToThread } from "./useAssistant";

// Fork-owned. The Status tab in the Assistant. The Assistant has no board of
// its own worth reading (its workstreams show under Overview's Working on), so
// the tab shows one Project's board at a time behind a picker, defaulting to
// the Project with the most waiting on the user. Every action goes to that
// Project's coordinator, the same way Overview's Needs you rows do.

const boardKey = (board: StatusBoard) => `${board.environmentId}:${board.projectId}`;

export function AssistantStatusBoard(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly state: AssistantNeedsYouState;
  readonly onRemoteReply: (entry: AssistantNeedsYouEntry) => void;
}) {
  const storedKey = useAssistantOverviewStore((state) => state.statusProjectKey);
  const setStoredKey = useAssistantOverviewStore((state) => state.setStatusProjectKey);
  const options = useMemo(
    () =>
      props.state.boards
        .map((board) => ({
          board,
          key: boardKey(board),
          waiting: countStatusesNeedingUser(board.statuses),
        }))
        .toSorted(
          (a, b) =>
            b.waiting - a.waiting || a.board.projectTitle.localeCompare(b.board.projectTitle),
        ),
    [props.state.boards],
  );
  const selected =
    options.find((option) => option.key === storedKey)?.board ?? options[0]?.board ?? null;
  const local =
    selected && props.state.liveEnvironmentIds.has(selected.environmentId)
      ? props.projects.find(
          (project) =>
            project.id === selected.projectId && project.environmentId === selected.environmentId,
        )
      : undefined;

  if (selected === null) {
    return (
      <p className="px-3 py-4 text-sm text-muted-foreground">
        {props.state.remoteBoardsNotice ??
          "No Projects with a coordinator yet. Create one and its Status board shows here."}
      </p>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-(--surface)"
      data-testid="assistant-status-board"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <Select
          value={boardKey(selected)}
          items={Object.fromEntries(
            options.map((option) => [option.key, option.board.projectTitle]),
          )}
          onValueChange={(value) => {
            if (value) setStoredKey(value);
          }}
        >
          <SelectTrigger size="sm" aria-label="Project" className="w-auto min-w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                <span className="flex items-center gap-1.5">
                  {option.board.projectTitle}
                  {option.waiting > 0 ? (
                    <span className="text-xs text-(--you-text) tabular-nums">{option.waiting}</span>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <div className="ms-auto -me-1.5">
          {local ? <CoordinatorRefresh key={boardKey(selected)} project={local} /> : null}
        </div>
      </div>
      {props.state.remoteBoardsNotice ? (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {props.state.remoteBoardsNotice}
        </p>
      ) : null}
      <div className="min-h-0 flex-1">
        {local ? (
          <CoordinatorBoard key={boardKey(selected)} project={local} />
        ) : (
          <RemoteBoard
            board={selected}
            peerSupportsActions={
              props.state.machines.find((m) => m.environmentId === selected.environmentId)
                ?.statusActions
            }
            onReply={props.onRemoteReply}
            refresh={props.state.refresh}
          />
        )}
      </div>
    </div>
  );
}

function RemoteBoard({
  board,
  peerSupportsActions,
  onReply,
  refresh,
}: {
  board: StatusBoard;
  peerSupportsActions: boolean | undefined;
  onReply: (entry: AssistantNeedsYouEntry) => void;
  refresh: () => void;
}) {
  const now = useMinuteNow();
  const groups = groupProjectStatuses(board.statuses);
  return (
    <div className="h-full space-y-3 overflow-y-auto p-3">
      <p className="text-xs text-muted-foreground">
        {board.machineLabel}
        {board.stale ? " · Last known board" : ""}
      </p>
      {groups.map(({ group, statuses }) => (
        <section key={group}>
          <h3 className="mb-1.5 text-xs font-semibold">
            {STATUS_GROUP_LABEL[group]}{" "}
            <span className="text-muted-foreground">{statuses.length}</span>
          </h3>
          <ul className="divide-y rounded-lg border border-border">
            {statuses.map((status) => {
              if (group === "decide" && status.decision) {
                const entry = { ...board, status: { ...status, decision: status.decision } };
                return (
                  <AssistantRemoteNeedsYouRow
                    key={status.id}
                    item={entry}
                    first
                    now={now}
                    onReply={() => onReply(entry)}
                  />
                );
              }
              return (
                <li key={status.id} className="space-y-1.5 p-2.5">
                  <p className="text-sm font-medium">{status.title}</p>
                  <p
                    className={
                      group === "waiting"
                        ? "text-xs text-warning-foreground"
                        : "text-xs text-muted-foreground"
                    }
                  >
                    {group === "waiting"
                      ? `${status.waitingOn ?? status.summary} · ${formatStatusAgeShort(statusKindSince(status), now)}`
                      : (status.action ?? status.summary)}
                  </p>
                  {group === "your-move" ? (
                    <YourMoveActions
                      environmentId={board.environmentId}
                      projectId={board.projectId}
                      coordinatorThreadId={board.coordinatorThreadId}
                      status={status}
                      machineLabel={board.machineLabel}
                      peerSupportsActions={peerSupportsActions}
                      stale={board.stale}
                      onChanged={refresh}
                    />
                  ) : null}
                  {status.detail ? (
                    <details className="text-xs text-muted-foreground">
                      <summary>Details</summary>
                      {status.detail}
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {!groups.length ? <p className="text-sm text-muted-foreground">Nothing open.</p> : null}
    </div>
  );
}

/**
 * The refresh icon for the selected Project's coordinator. It sends through
 * the same cross-server path as Overview's rows, so a Project on another
 * machine is reached the same way; it is disabled while that machine is away.
 */
function CoordinatorRefresh({ project }: { project: EnvironmentProject }) {
  const send = useSendToThread();
  const coordinatorId = project.assistant!.coordinatorThreadId as ThreadId;
  const coordinatorRef = useMemo(
    () => scopeThreadRef(project.environmentId, coordinatorId),
    [coordinatorId, project.environmentId],
  );
  const coordinator = useThreadShell(coordinatorRef);
  const runtimeMode = coordinator?.runtimeMode ?? null;
  const request = useCallback(
    () =>
      runtimeMode === null
        ? Promise.resolve(false)
        : send({
            environmentId: project.environmentId,
            threadId: coordinatorId,
            text: STATUS_REFRESH_PROMPT,
            runtimeMode,
          }),
    [coordinatorId, project.environmentId, runtimeMode, send],
  );
  const refresh = useStatusRefresh({
    environmentId: project.environmentId,
    statuses: project.assistant?.statuses,
    send: request,
  });
  return <StatusRefreshButton refresh={refresh} />;
}

function CoordinatorBoard({ project }: { project: EnvironmentProject }) {
  const navigate = useNavigate();
  const serverConfig = useServerConfigs().get(project.environmentId) ?? null;
  const coordinatorId = project.assistant!.coordinatorThreadId as ThreadId;
  const coordinatorRef = useMemo(
    () => scopeThreadRef(project.environmentId, coordinatorId),
    [coordinatorId, project.environmentId],
  );
  const submitDecision = useSendStatusDecision();
  // Answers sent from here this session; the row reads as pending
  // until the coordinator records the answer.
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());

  const openCoordinator = (status: ProjectStatus) => {
    setComposerReply(scopedThreadKey(coordinatorRef), {
      kind: "status",
      tag: statusReplyTagFor(status),
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(coordinatorRef),
    });
  };

  const answer = async (status: ProjectStatus, label: string) => {
    const decision = status.decision;
    if (!decision || decision.answeredAt !== undefined) return;
    const key = recommendationKey(status, decision);
    if (sent.has(key)) return;
    setSent((current) => new Set(current).add(key));
    const ok = await submitDecision(project, status, label);
    if (!ok) {
      setSent((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  if (serverConfig?.environment.capabilities.projectStatus !== true) {
    return (
      <p className="px-3 py-4 text-sm text-muted-foreground">
        This Project's server has no Status board.
      </p>
    );
  }

  return (
    <ProjectStatusPanelContent
      threadRef={coordinatorRef}
      project={project}
      stallMinutes={statusStallMinutesOf(serverConfig.settings?.statusStallMinutes)}
      onReply={openCoordinator}
      onAskForUpdate={openCoordinator}
      onGoWithRecommendation={(status) => {
        if (status.decision) void answer(status, recommendationButtonLabel(status.decision));
      }}
      sentRecommendations={sent}
    />
  );
}
