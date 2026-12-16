import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AgentMachineStatus, EnvironmentId, ThreadId } from "@t3tools/contracts";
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
import { canLinkActivityThread, isFreshMachineSample, machineActivityState } from "./machineActivity.logic";

type Activity = NonNullable<AgentMachineStatus["activity"]>;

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
    resources.push(`${(activity.availableBytes / 2 ** 30).toFixed(1)} GiB available`);
  if (activity?.reservedBytes !== undefined)
    resources.push(`${(activity.reservedBytes / 2 ** 30).toFixed(1)} GiB reserved`);
  if (freshResources && activity?.cpuCount !== undefined)
    resources.push(`${activity.cpuCount} logical CPUs`);
  return {
    lastReport:
      lastReport && Number.isFinite(Date.parse(lastReport))
        ? new Date(lastReport).toLocaleString()
        : "Unknown",
    summary: activity
      ? activity.agents.length || activity.jobs?.length
        ? counts(activity.agents)
        : activity.jobs
          ? "Idle"
          : "No active agents"
      : state === "stale"
        ? "Stale report · Activity unknown"
        : "Activity unknown",
    projects,
    jobs: activity?.jobs,
    reason: activity?.reason,
    resources: resources.join(" · "),
  };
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
  check,
}: {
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
        const report = activityPresentation(status, time, check.phase === "failed");
        const constraints = [
          !machine.enabled
            ? "Dispatch disabled"
            : machine.preference === 0
              ? "Manual dispatch only"
              : null,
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
