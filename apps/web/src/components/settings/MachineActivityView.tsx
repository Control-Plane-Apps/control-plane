import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  AgentMachineStatus,
  AgentMachineTurnover,
  AgentPlacementSettings,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { useThreadShell } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";
import type { AgentMachinesCheckState } from "./AgentMachinesSettings";
import {
  agentMachineStatusPresentation,
  type LinkedAgentMachine,
} from "./AgentMachinesSettings.logic";
import {
  canLinkActivityThread,
  dispatchConstraint,
  isFreshMachineSample,
  machineActivityState,
} from "./machineActivity.logic";

type Activity = NonNullable<AgentMachineStatus["activity"]>;

function memorySize(bytes: number) {
  const gib = bytes / 2 ** 30;
  return gib > 0 && gib < 0.1 ? "<0.1 GiB" : `${gib.toFixed(1)} GiB`;
}

function counts(agents: Activity["agents"]) {
  const managers = agents.filter((agent) => agent.role === "manager").length;
  const workers = agents.length - managers;
  return `${managers} manager${managers === 1 ? "" : "s"} · ${workers} worker${workers === 1 ? "" : "s"}`;
}

export function activityPresentation(
  status: AgentMachineStatus | undefined,
  now: number,
  failed: boolean,
) {
  const state = machineActivityState(status, now);
  const activity = !failed && state === "fresh" ? status?.activity : undefined;
  const lastReport = status?.activity?.reportedAt ?? status?.lastReportedAt;
  const projects = new Map<string, Activity["agents"][number][]>();
  for (const agent of activity?.agents ?? []) {
    const group = projects.get(agent.projectId);
    if (group) group.push(agent);
    else projects.set(agent.projectId, [agent]);
  }
  const resources: string[] = [];
  const freshResources =
    activity?.resourcesSampledAt === undefined ||
    isFreshMachineSample(activity.resourcesSampledAt, now);
  if (freshResources && activity?.availableBytes !== undefined)
    resources.push(`${memorySize(activity.availableBytes)} available`);
  if (freshResources && activity?.reservedBytes !== undefined)
    resources.push(`${memorySize(activity.reservedBytes)} reserved`);
  if (freshResources && activity?.cpuCount !== undefined)
    resources.push(`${activity.cpuCount} logical CPUs`);
  return {
    lastReport:
      lastReport && Number.isFinite(Date.parse(lastReport))
        ? new Date(lastReport).toLocaleString()
        : "Unknown",
    summary: activity
      ? activity.agents.length
        ? counts(activity.agents)
        : activity.jobs === undefined
          ? "No active agents"
          : activity.jobs.length
            ? "Supervised jobs running"
            : "Idle"
      : state === "stale"
        ? "Stale report · Activity unknown"
        : failed
          ? "Check failed · Activity unknown"
          : status?.status === "connected" && !status.activity
            ? "No activity report · Activity unknown"
            : "Activity unknown",
    jobsUnknown: activity !== undefined && activity.jobs === undefined,
    idle: activity?.agents.length === 0 && activity.jobs?.length === 0,
    projects,
    jobs: activity?.jobs,
    turnover: activity ? (activity.turnover ?? null) : undefined,
    reason:
      activity?.reason ||
      (activity && status?.matchedProjectCount === 0 && status.projectCount > 0
        ? "No matching Projects"
        : undefined),
    resources: resources.join(" · "),
  };
}

export function activityForCheck(check: AgentMachinesCheckState, machineId: string, now: number) {
  // Manual retries change the phase, but only a successful observation clears the error.
  return activityPresentation(
    check.statuses.get(machineId),
    Math.max(now, check.checkedAt),
    check.phase === "failed" || check.error !== undefined,
  );
}

function turnoverOutcome(row: AgentMachineTurnover) {
  const { startedAt, completedAt, state, elapsedMs, reason } = row;
  const unknown = reason ? `Next start unknown · ${reason}` : "Next start unknown";
  if (row.duplicateReceipts || row.delayedReceipts) return unknown;
  if (state === "waiting" && reason?.trim() && startedAt === undefined && elapsedMs === undefined) {
    return `Waiting · ${reason === "no-ready-work" ? "No ready work" : reason}`;
  }
  if (
    state === "started" &&
    !reason &&
    startedAt &&
    elapsedMs !== undefined &&
    elapsedMs >= 0 &&
    Date.parse(startedAt) - Date.parse(completedAt) === elapsedMs
  ) {
    const duration = elapsedMs < 1000 ? `${elapsedMs} ms` : `${elapsedMs / 1000} s`;
    return `Next start after ${duration}`;
  }
  return unknown;
}

function Turnover({ rows }: { rows: readonly AgentMachineTurnover[] | null }) {
  if (!rows) return <p className="text-muted-foreground">Turnover unknown</p>;
  if (!rows.length) return <p className="text-muted-foreground">No completions reported</p>;
  return (
    <div className="pt-1">
      <h5 className="font-medium">Turnover</h5>
      <ul className="space-y-1">
        {rows.map((row, index) => (
          <li
            key={JSON.stringify([
              row.projectId,
              row.owner,
              row.assignmentId,
              row.phaseId,
              row.attempt,
              row.completedAt,
              index,
            ])}
          >
            <p>
              Project {row.projectId} · {row.assignmentId} · {row.phaseId} · Attempt {row.attempt}
            </p>
            <p className="text-muted-foreground">
              Owner {row.owner} · Completed{" "}
              <time dateTime={row.completedAt}>{new Date(row.completedAt).toLocaleString()}</time>
            </p>
            <p>{turnoverOutcome(row)}</p>
            {(row.duplicateReceipts > 0 || row.delayedReceipts > 0) && (
              <p className="text-warning">
                Receipts · {row.duplicateReceipts} duplicate · {row.delayedReceipts} delayed
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ThreadTitle({
  machineId,
  peerProjectId,
  threadId,
  title,
}: {
  machineId: string;
  peerProjectId?: string | undefined;
  threadId: string;
  title: string;
}) {
  const environment = useEnvironment(machineId as EnvironmentId);
  const ref = scopeThreadRef(machineId as EnvironmentId, threadId as ThreadId);
  const shell = useThreadShell(ref);
  if (
    environment?.connection.phase !== "connected" ||
    !canLinkActivityThread(machineId, peerProjectId, threadId, shell)
  ) {
    return <span>{title}</span>;
  }
  return (
    <Link
      className="underline underline-offset-2"
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
    >
      {title}
    </Link>
  );
}

export function MachineActivityView({
  machines,
  placement,
  check,
}: {
  placement: AgentPlacementSettings;
  machines: readonly LinkedAgentMachine[];
  check: AgentMachinesCheckState;
}) {
  // Age reports even when a refresh stalls.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(Date.now());
    };
    const timer = window.setInterval(tick, 5_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  if (!machines.length) return null;
  return (
    <section aria-label="Active work" className="space-y-3 px-3 py-3 text-xs sm:px-4">
      <h3 className="text-sm font-medium">Active work</h3>
      {machines.map((machine) => {
        const status = check.statuses.get(machine.id);
        const time = Math.max(now, check.checkedAt);
        const report = activityForCheck(check, machine.id, now);
        const constraints = [
          dispatchConstraint(placement, machine.id),
          status && status.status !== "connected"
            ? agentMachineStatusPresentation(status, time).label
            : null,
          report.reason,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <article key={machine.id} className="space-y-1 wrap-anywhere">
            <div className="flex flex-wrap justify-between gap-x-2">
              <h4 className="font-medium">{machine.label}</h4>
              <span>{report.summary}</span>
            </div>
            <p className="text-muted-foreground">Last report: {report.lastReport}</p>
            {constraints && <p className="text-warning">{constraints}</p>}
            {report.idle && !constraints && (
              <p className="text-muted-foreground">No reason for inactivity reported.</p>
            )}
            {report.jobsUnknown && <p className="text-muted-foreground">Supervised jobs unknown</p>}
            {report.resources && <p className="text-muted-foreground">{report.resources}</p>}
            {Array.from(report.projects, ([id, agents]) => (
              <div key={id} className="pt-1">
                <h5 className="font-medium">
                  {agents[0]?.projectName}{" "}
                  <span className="font-normal text-muted-foreground">{counts(agents)}</span>
                </h5>
                <ul>
                  {agents.map((agent) => (
                    <li className="flex gap-2 py-0.5" key={agent.threadId}>
                      <span className="w-14 shrink-0 text-muted-foreground capitalize">
                        {agent.role}
                      </span>
                      <ThreadTitle machineId={machine.id} {...agent} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {report.turnover !== undefined && <Turnover rows={report.turnover} />}
            {report.jobs && (
              <div className="pt-1">
                <h5 className="font-medium">Supervised jobs ({report.jobs.length})</h5>
                <ul>
                  {report.jobs.map((job) => (
                    <li key={job.id}>
                      <ThreadTitle
                        machineId={machine.id}
                        peerProjectId={job.peerProjectId}
                        threadId={job.ownerThreadId}
                        title={job.title}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
