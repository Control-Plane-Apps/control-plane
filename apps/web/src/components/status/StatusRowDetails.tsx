import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useEnvironment } from "../../state/environments";
import { useThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isAutoAcceptArmed,
  type StatusRemoteAgent,
  statusRemoteAgentOfflineAt,
  statusKindOf,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { type ReactNode, useState, useEffect } from "react";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import {
  canToggleAutoAccept,
  decisionKey,
  describeRemoteAgent,
  describeDecisionDeadline,
  formatDeadlineShort,
  formatStatusAge,
  showsFullRecommendation,
  type LiveAgentTone,
} from "./projectStatus.logic";

export function useStatusAutomation(environmentId: EnvironmentId, projectId: ProjectId) {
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
      environmentId,
      input: {
        projectId,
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

  return (status: ProjectStatus) => ({
    pending: !!status.decision && automating.has(decisionKey(status, status.decision)),
    setEnabled: (enabled: boolean) => void setAutoAccept(status, enabled),
  });
}

function AgentLabel({
  label,
  tone,
  description,
  onOpen,
}: {
  label: string;
  tone: LiveAgentTone;
  description?: string;
  onOpen?: (() => void) | undefined;
}) {
  const classes = cn(
    "inline-flex min-w-0 items-center gap-1.5",
    tone === "working"
      ? "text-info-foreground"
      : tone === "attention"
        ? "text-warning-foreground"
        : "text-muted-foreground",
  );
  const content = (
    <>
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tone === "working"
            ? "bg-info"
            : tone === "attention"
              ? "bg-warning"
              : "bg-muted-foreground/40",
        )}
      />
      <span className="truncate">{label}</span>
    </>
  );
  const element = onOpen ? (
    <button
      type="button"
      aria-label={description}
      className={cn(
        classes,
        "cursor-pointer underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none",
      )}
      onClick={onOpen}
    >
      {content}
    </button>
  ) : (
    <span className={classes}>{content}</span>
  );
  if (!description) return element;
  return (
    <Tooltip>
      <TooltipTrigger render={element} />
      <TooltipPopup>{description}</TooltipPopup>
    </Tooltip>
  );
}

export function RemoteAgentLink({ agent, now }: { agent: StatusRemoteAgent; now: number }) {
  const ref = scopeThreadRef(agent.machineId, agent.threadId);
  const shell = useThreadShell(ref);
  const machine = useEnvironment(agent.machineId);
  const navigate = useNavigate();
  const offlineAt = statusRemoteAgentOfflineAt(agent);
  const [transitionAt, setTransitionAt] = useState(0);
  useEffect(() => {
    if (offlineAt === null || now >= offlineAt) return;
    const timer = setTimeout(() => setTransitionAt(offlineAt), Math.max(0, offlineAt - Date.now()));
    return () => clearTimeout(timer);
  }, [offlineAt, now]);
  const { canOpen, ...label } = describeRemoteAgent(
    agent,
    machine?.connection.phase,
    !!shell,
    Math.max(now, transitionAt),
  );
  return (
    <AgentLabel
      {...label}
      onOpen={
        canOpen
          ? () =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(ref),
              })
          : undefined
      }
    />
  );
}

export function StatusRowDetails({
  id,
  status,
  now,
  summary,
  liveAgents,
  agentTitles,
  onOpenThread,
  automation,
  className,
  children,
}: {
  id: string;
  status: ProjectStatus;
  now: number;
  summary?: string;
  liveAgents?: readonly {
    threadId: ThreadId;
    label: string;
    description: string;
    tone: LiveAgentTone;
  }[];
  agentTitles?: Readonly<Record<string, string>> | undefined;
  onOpenThread?: (threadId: ThreadId) => void;
  automation?: { pending: boolean; setEnabled: (enabled: boolean) => void };
  className?: string;
  children?: ReactNode;
}) {
  const decision = status.decision;
  const deadline = decision && describeDecisionDeadline(decision, now);
  return (
    <div
      id={id}
      className={cn(
        "flex flex-col gap-1.5 text-(length:--fs-secondary) leading-(--lh-secondary) text-(--text-2)",
        className,
      )}
    >
      {summary && <p>{summary}</p>}
      {status.detail !== undefined ? <p>{status.detail}</p> : null}
      {decision?.why !== undefined ? <p>Why: {decision.why}</p> : null}
      {decision !== undefined && showsFullRecommendation(decision) ? (
        <p>Recommended: {decision.recommendation}</p>
      ) : null}
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        {status.remoteAgents
          ?.filter((agent) => status.agents?.includes(agent.threadId))
          .map((agent) => (
            <RemoteAgentLink key={agent.threadId} agent={agent} now={now} />
          ))}
        {liveAgents
          ?.filter(
            (local) => !status.remoteAgents?.some((agent) => agent.threadId === local.threadId),
          )
          .map((agent) => (
            <span key={agent.threadId} className="inline-flex min-w-0 items-center gap-1.5">
              <AgentLabel
                label={agent.label}
                description={agent.description}
                tone={agent.tone}
                onOpen={() => onOpenThread?.(agent.threadId)}
              />
              <span aria-hidden>·</span>
            </span>
          ))}
        {agentTitles &&
          status.agents?.map((threadId) => {
            if (status.remoteAgents?.some((agent) => agent.threadId === threadId)) return null;
            const candidate = agentTitles[threadId];
            const title = typeof candidate === "string" ? candidate.trim() : "";
            return title && title !== threadId ? (
              <span key={threadId} className="text-muted-foreground">
                {title} <span aria-hidden>·</span>
              </span>
            ) : null;
          })}
        <span>updated {formatStatusAge(status.updatedAt, now)}</span>
        {deadline != null ? (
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
      {automation && decision?.deadline !== undefined && canToggleAutoAccept(decision, now) ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <Switch
            size="sm"
            checked={isAutoAcceptArmed(decision)}
            disabled={automation.pending}
            onCheckedChange={automation.setEnabled}
          />
          <span>
            Go with the recommendation if I don't reply by{" "}
            {formatDeadlineShort(decision.deadline, now)}
          </span>
        </label>
      ) : null}
      {status.url && /^https?:\/\//i.test(status.url) && statusKindOf(status) !== "your-move" ? (
        <a className="w-fit underline" href={status.url} target="_blank" rel="noopener noreferrer">
          Open link
        </a>
      ) : null}
      {children}
    </div>
  );
}
