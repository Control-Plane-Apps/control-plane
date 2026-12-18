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

function jobKey(job: NonNullable<Activity["jobs"]>[number]) {
  return JSON.stringify([job.projectId, job.peerProjectId, job.ownerThreadId, job.id]);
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
  // A home Project name is only evidence for the same Project on this peer.
  const jobProjects = new Map<string, Activity["agents"][number]>();
  for (const [id, agents] of projects) {
    const first = agents[0];
    if (
      first?.peerProjectId &&
      agents.every(
        (agent) =>
          agent.peerProjectId === first.peerProjectId && agent.projectName === first.projectName,
      )
    ) {
      jobProjects.set(id, first);
    }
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
    jobs:
      activity?.jobs &&
      Array.from(new Map(activity.jobs.map((job) => [jobKey(job), job])).values()),
    jobProjectName(job: NonNullable<Activity["jobs"]>[number]) {
      const project = jobProjects.get(job.projectId);
      return project && project.peerProjectId === job.peerProjectId
        ? project.projectName.trim() || null
        : null;
    },
    capacityWaits: activity?.capacityWaits,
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
  const status = check.statuses.get(machineId);
  return activityPresentation(
    status?.id === machineId ? status : undefined,
    Math.max(now, check.checkedAt),
    check.phase === "failed" || check.error !== undefined,
  );
}

function duration(ms: number) {
  return ms < 1000 ? `${ms} ms` : `${ms / 1000} s`;
}

function turnoverOutcome(row: AgentMachineTurnover, reported: number, now: number) {
  const { startedAt, completedAt, state, elapsedMs, reason } = row;
  const unknown =
    state === "unknown" && reason ? `Next start unknown · ${reason}` : "Next start unknown";
  const completed = Date.parse(completedAt ?? row.observedAt ?? "");
  if (row.duplicateReceipts || row.delayedReceipts || !(completed <= reported && reported <= now))
    return unknown;
  if (
    state === "waiting" &&
    reason &&
    ["hold", "stopped", "dependency", "no-ready-work"].includes(reason) &&
    row.observedAt === undefined &&
    row.expiresAt === undefined &&
    row.releasedAt === undefined &&
    startedAt === undefined &&
    elapsedMs === undefined
  )
    return `Waiting · ${reason === "no-ready-work" ? "No ready work" : reason}`;
  if (
    state !== "released" &&
    (row.observedAt !== undefined || row.expiresAt !== undefined || state === "waiting")
  ) {
    const observed = Date.parse(row.observedAt ?? "");
    const expires = Date.parse(row.expiresAt ?? "");
    if (
      state !== "waiting" ||
      !reason?.trim() ||
      startedAt !== undefined ||
      elapsedMs !== undefined ||
      row.releasedAt !== undefined ||
      !(completed <= observed && observed <= reported && now < expires)
    )
      return unknown;
    return `Waiting · ${reason === "no-ready-work" ? "No ready work" : reason}`;
  }
  if (row.releasedAt !== undefined) {
    const released = Date.parse(row.releasedAt);
    if (
      state !== "released" ||
      !(Date.parse(row.observedAt ?? "") <= released && now < Date.parse(row.expiresAt ?? "")) ||
      reason ||
      startedAt !== undefined ||
      elapsedMs !== undefined ||
      !(completed <= released && released <= reported)
    )
      return unknown;
    return `Delay since release at last report · ${duration(reported - released)} · Next start unknown`;
  }
  if (
    state === "started" &&
    completedAt &&
    !reason &&
    startedAt &&
    elapsedMs !== undefined &&
    elapsedMs >= 0 &&
    Date.parse(startedAt) <= reported &&
    Date.parse(startedAt) - Date.parse(completedAt) === elapsedMs
  ) {
    return `Next start after ${duration(elapsedMs)}`;
  }
  return unknown;
}

function Turnover({
  rows,
  reported,
  now,
}: {
  rows: readonly AgentMachineTurnover[] | null;
  reported: number;
  now: number;
}) {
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
              Owner {row.owner}
              {row.completedAt && (
                <>
                  {" "}
                  · Completed{" "}
                  <time dateTime={row.completedAt}>
                    {new Date(row.completedAt).toLocaleString()}
                  </time>
                </>
              )}
            </p>
            <p>{turnoverOutcome(row, reported, now)}</p>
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
  jobProject,
}: {
  machineId: string;
  peerProjectId?: string | undefined;
  threadId: string;
  title: string;
  jobProject?: string | null;
}) {
  const environmentId = machineId as EnvironmentId;
  const environment = useEnvironment(environmentId);
  const ref = scopeThreadRef(environmentId, threadId as ThreadId);
  const shell = useThreadShell(ref);
  const connected = environment?.connection.phase === "connected";
  const owner =
    connected && canLinkActivityThread(machineId, peerProjectId, threadId, shell) ? shell : null;
  const label = owner ? (
    <Link
      className="underline underline-offset-2"
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
    >
      {title}
    </Link>
  ) : (
    <span>{title}</span>
  );
  if (jobProject === undefined) return label;
  return (
    <>
      {label}{" "}
      <span className="text-muted-foreground">
        Project {connected && jobProject ? jobProject : "unknown"}
        {" · "}Owner {owner?.title.trim() || "unknown"}
      </span>
    </>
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
            {report.idle && !constraints && !report.capacityWaits?.length && (
              <p className="text-muted-foreground">No reason for inactivity reported.</p>
            )}
            {report.jobsUnknown && <p className="text-muted-foreground">Supervised jobs unknown</p>}
            {report.resources && (
              <p className="text-muted-foreground">Host resources · {report.resources}</p>
            )}
            {!!report.capacityWaits?.length && (
              <div className="pt-1">
                <h5 className="font-medium">
                  Waiting for capacity ({report.capacityWaits.length})
                </h5>
                <ul className="space-y-1">
                  {report.capacityWaits.map((wait) => (
                    <li key={JSON.stringify([wait.projectId, wait.assignmentId, wait.phaseId])}>
                      <p>
                        Project {wait.projectId} · {wait.assignmentId} · {wait.phaseId}
                      </p>
                      <p className="text-warning">{wait.measurement}</p>
                      <p className="text-muted-foreground">
                        {wait.nextCheckAt && Date.parse(wait.nextCheckAt) > time ? (
                          <>
                            Next automatic check{" "}
                            <time dateTime={wait.nextCheckAt}>
                              {new Date(wait.nextCheckAt).toLocaleString()}
                            </time>
                          </>
                        ) : wait.nextCheckAt && Date.parse(wait.nextCheckAt) <= time ? (
                          "Check due · Awaiting updated report"
                        ) : (
                          "Next automatic check unknown"
                        )}
                      </p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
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
            {report.turnover !== undefined && (
              <Turnover
                rows={report.turnover}
                reported={Date.parse(status?.activity?.reportedAt ?? "")}
                now={time}
              />
            )}
            {report.jobs && (
              <div className="pt-1">
                <h5 className="font-medium">Supervised jobs ({report.jobs.length})</h5>
                <ul>
                  {report.jobs.map((job) => (
                    <li key={jobKey(job)}>
                      <ThreadTitle
                        machineId={machine.id}
                        peerProjectId={job.peerProjectId}
                        threadId={job.ownerThreadId}
                        title={job.title}
                        jobProject={report.jobProjectName(job)}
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
