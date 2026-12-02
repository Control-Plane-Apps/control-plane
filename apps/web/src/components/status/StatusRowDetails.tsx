import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isAutoAcceptArmed,
  statusKindOf,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { type ReactNode, useState } from "react";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  canToggleAutoAccept,
  decisionKey,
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

export function StatusRowDetails({
  id,
  status,
  now,
  summary,
  liveAgents,
  unavailableAgents,
  onOpenThread,
  automation,
  className,
  children,
}: {
  id: string;
  status: ProjectStatus;
  now: number;
  summary?: string;
  liveAgents?: readonly { threadId: ThreadId; label: string; tone: LiveAgentTone }[];
  unavailableAgents?: readonly ThreadId[];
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
        {liveAgents?.map((agent) => (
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
              onClick={() => onOpenThread?.(agent.threadId)}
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
        {unavailableAgents?.map((threadId) => (
          <span key={threadId} className="break-all text-muted-foreground">
            Agent {threadId} · live state unavailable
          </span>
        ))}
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
      {decision?.deadline !== undefined && canToggleAutoAccept(decision, now) ? (
        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <Switch
            size="sm"
            checked={isAutoAcceptArmed(decision)}
            disabled={!automation || automation.pending}
            onCheckedChange={(checked) => automation?.setEnabled(checked)}
          />
          <span>
            Go with the recommendation if I don't reply by{" "}
            {formatDeadlineShort(decision.deadline, now)}
            {!automation && " (connect directly to change)"}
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
