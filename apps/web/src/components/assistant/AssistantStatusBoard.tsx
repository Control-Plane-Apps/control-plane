import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  projectSourceLabel,
  countStatusesNeedingUser,
  type ProjectStatus,
  STATUS_REFRESH_PROMPT,
  statusStallMinutesOf,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";

import { useServerConfigs, useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectStatusPanelContent } from "../status/ProjectStatusPanel";
import { DECLINE_RECOMMENDATION, recommendationKey } from "../status/projectStatus.logic";
import { StatusRefreshButton } from "../status/StatusRefreshButton";
import { useStatusRefresh } from "../status/useStatusRefresh";
import { statusReplyTagFor, useStatusReplyStore } from "../status/statusReplyStore";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useAssistantOverviewStore } from "./assistantOverviewStore";
import { recommendationTextFor, useSendToThread } from "./useAssistant";

// Fork-owned. The Status tab in the Assistant. The Assistant has no board of
// its own worth reading (its workstreams show under Overview's Working on), so
// the tab shows one Project's board at a time behind a picker, defaulting to
// the Project with the most waiting on the user. Every action goes to that
// Project's coordinator, the same way Overview's Needs you rows do.

const projectKey = (project: EnvironmentProject) => `${project.environmentId}:${project.id}`;

export function AssistantStatusBoard(props: {
  /** Projects in the Assistant's reach, excluding the Assistant itself. */
  readonly projects: ReadonlyArray<EnvironmentProject>;
}) {
  const storedKey = useAssistantOverviewStore((state) => state.statusProjectKey);
  const setStoredKey = useAssistantOverviewStore((state) => state.setStatusProjectKey);
  const options = useMemo(
    () =>
      props.projects
        .map((project) => ({
          project,
          waiting: countStatusesNeedingUser(project.assistant?.statuses),
        }))
        .toSorted(
          (a, b) => b.waiting - a.waiting || a.project.title.localeCompare(b.project.title),
        ),
    [props.projects],
  );
  const selected =
    options.find((option) => projectKey(option.project) === storedKey)?.project ??
    options[0]?.project ??
    null;

  if (selected === null) {
    return (
      <p className="px-3 py-4 text-sm text-muted-foreground">
        No Projects with a coordinator yet. Create one and its Status board shows here.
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
          value={projectKey(selected)}
          items={Object.fromEntries(
            options.map((option) => [
              projectKey(option.project),
              projectSourceLabel(option.project),
            ]),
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
              <SelectItem key={projectKey(option.project)} value={projectKey(option.project)}>
                <span className="flex items-center gap-1.5">
                  <ProjectFavicon project={option.project} className="size-3.5 shrink-0" />
                  {projectSourceLabel(option.project)}
                  {option.waiting > 0 ? (
                    <span className="text-xs text-(--you-text) tabular-nums">{option.waiting}</span>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <div className="ms-auto -me-1.5">
          <CoordinatorRefresh key={projectKey(selected)} project={selected} />
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <CoordinatorBoard key={projectKey(selected)} project={selected} />
      </div>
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
  const send = useSendToThread();
  const serverConfig = useServerConfigs().get(project.environmentId) ?? null;
  const coordinatorId = project.assistant!.coordinatorThreadId as ThreadId;
  const coordinatorRef = useMemo(
    () => scopeThreadRef(project.environmentId, coordinatorId),
    [coordinatorId, project.environmentId],
  );
  const coordinator = useThreadShell(coordinatorRef);
  const replyToDecision = useAtomCommand(serverEnvironment.assistantNeedsYouReply);
  // Answers sent from here this session; the row reads as pending
  // until the coordinator records the answer.
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());

  const openCoordinator = (status: ProjectStatus) => {
    useStatusReplyStore
      .getState()
      .setTag(scopedThreadKey(coordinatorRef), statusReplyTagFor(status));
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(coordinatorRef),
    });
  };

  const decline = async (status: ProjectStatus) => {
    const decision = status.decision;
    if (!decision || decision.answeredAt !== undefined) return;
    const key = recommendationKey(status, decision);
    if (sent.has(key)) return;
    setSent((current) => new Set(current).add(key));
    const result = await replyToDecision({
      environmentId: project.environmentId,
      input: {
        environmentId: project.environmentId,
        projectId: project.id,
        coordinatorThreadId: coordinatorId,
        statusId: status.id,
        openedAt: decision.openedAt,
        text: DECLINE_RECOMMENDATION,
      },
    });
    if (result._tag === "Failure") {
      setSent((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const goWithRecommendation = async (status: ProjectStatus) => {
    const decision = status.decision;
    const text = recommendationTextFor(status);
    if (decision === undefined || text === null) return;
    const busy =
      coordinator?.session?.status === "running" || coordinator?.session?.status === "starting";
    // A busy coordinator would be steered mid-turn; its own composer queues instead.
    if (busy || coordinator === null) {
      openCoordinator(status);
      return;
    }
    const key = recommendationKey(status, decision);
    setSent((current) => new Set(current).add(key));
    const ok = await send({
      environmentId: project.environmentId,
      threadId: coordinatorId,
      text,
      runtimeMode: coordinator.runtimeMode,
    });
    if (!ok)
      setSent((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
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
      onGoWithRecommendation={(status) => void goWithRecommendation(status)}
      onDecline={(status) => void decline(status)}
      sentRecommendations={sent}
    />
  );
}
