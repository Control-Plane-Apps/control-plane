import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  activeSummaryPullRequests,
  groupSummaryWaiting,
  SUMMARY_SECTION_LIMIT,
  summaryAgents,
  summaryNeedsYou,
  summaryPullRequests,
  summaryWorking,
  visibleSummarySections,
  type SummaryPullRequest,
} from "@t3tools/client-runtime/state/projectSummary";
import type { ProjectStatus } from "@t3tools/contracts";
import { type ReactNode, useMemo, useState } from "react";

import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { ProjectMark } from "../ProjectMark";

// The Summary: what a Project's coordinator is doing, at a glance. Sections
// with nothing in them are left out, heading and all, with no empty state.

const AGENT_MARKS_MAX = 4;

export interface ProjectSummaryProps {
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Unanswered decisions not already on their way. */
  readonly decisionCount: number;
  readonly decisionsOpen: boolean;
  readonly onToggleDecisions: () => void;
  /** Opens the full board, optionally with one row expanded. */
  readonly onOpenBoard: (statusId?: string) => void;
  readonly children?: ReactNode;
}

export function ProjectSummary(props: ProjectSummaryProps) {
  const { project, threads } = props;
  const statuses: ReadonlyArray<ProjectStatus> = project.assistant?.statuses ?? [];
  const working = useMemo(() => summaryWorking(statuses), [statuses]);
  const needsYou = useMemo(() => summaryNeedsYou(statuses), [statuses]);
  const waiting = useMemo(() => groupSummaryWaiting(statuses), [statuses]);
  const agents = useMemo(
    () => summaryAgents(threads, project.assistant?.coordinatorThreadId ?? null),
    [project.assistant?.coordinatorThreadId, threads],
  );
  const pullRequests = useMemo(() => summaryPullRequests(threads), [threads]);
  const activePullRequests = useMemo(() => activeSummaryPullRequests(pullRequests), [pullRequests]);
  const [allPullRequests, setAllPullRequests] = useState(false);
  const sections = visibleSummarySections({
    needsYou: needsYou.length,
    working: working.length,
    waiting: waiting.length,
    agents: agents.working.length + agents.finished.length,
    activePullRequests: activePullRequests.length,
  });
  const waitingTotal = waiting.reduce((total, group) => total + group.count, 0);

  return (
    <div className="flex flex-col gap-5 px-5 pt-2 pb-5 text-[13px] leading-5">
      {props.children}
      {props.decisionCount > 0 || props.decisionsOpen ? (
        <div>
          <button
            type="button"
            aria-expanded={props.decisionsOpen}
            onClick={props.onToggleDecisions}
            className={cn(
              "flex h-8 cursor-pointer items-center gap-2 rounded-full ps-3.5 pe-3 font-medium whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              props.decisionsOpen
                ? "bg-black/8 text-(--text) hover:bg-black/10 dark:bg-white/10 dark:hover:bg-white/14"
                : "bg-(--text) text-(--surface) hover:opacity-90",
            )}
          >
            Make decisions
            <span className="font-normal tabular-nums opacity-60">{props.decisionCount}</span>
          </button>
        </div>
      ) : null}
      {sections.map((section) => {
        switch (section) {
          case "needs-you":
            return (
              <SummarySection key={section} title="Needs you" count={needsYou.length}>
                {needsYou.slice(0, SUMMARY_SECTION_LIMIT).map((status) => (
                  <SummaryRow key={status.id} onClick={() => props.onOpenBoard(status.id)}>
                    <span className="min-w-0 flex-1 truncate">{status.title}</span>
                  </SummaryRow>
                ))}
                {needsYou.length > SUMMARY_SECTION_LIMIT ? (
                  <ViewAllRow onClick={() => props.onOpenBoard()} />
                ) : null}
              </SummarySection>
            );
          case "working":
            return (
              <SummarySection key={section} title="Working" count={working.length}>
                {working.slice(0, SUMMARY_SECTION_LIMIT).map((status) => (
                  <SummaryRow key={status.id} onClick={() => props.onOpenBoard(status.id)}>
                    <span className="min-w-0 flex-1 truncate text-(--text-3)">{status.title}</span>
                  </SummaryRow>
                ))}
                {working.length > SUMMARY_SECTION_LIMIT ? (
                  <ViewAllRow onClick={() => props.onOpenBoard()} />
                ) : null}
              </SummarySection>
            );
          case "waiting":
            return (
              <SummarySection key={section} title="Waiting on" count={waitingTotal}>
                {waiting.slice(0, SUMMARY_SECTION_LIMIT).map((group) => (
                  <SummaryRow
                    key={group.label}
                    onClick={() => props.onOpenBoard(group.statusIds[0])}
                  >
                    <span className="min-w-0 flex-1 truncate">{group.label}</span>
                    <span className="shrink-0 text-(--text-3) tabular-nums">{group.count}</span>
                  </SummaryRow>
                ))}
                {waiting.length > SUMMARY_SECTION_LIMIT ? (
                  <ViewAllRow onClick={() => props.onOpenBoard()} />
                ) : null}
              </SummarySection>
            );
          case "agents":
            return (
              <SummarySection key={section} title="Agents">
                {agents.working.length > 0 ? (
                  <AgentsLine threads={agents.working} label={`${agents.working.length} working`} />
                ) : null}
                {agents.finished.length > 0 ? (
                  <AgentsLine
                    threads={agents.finished}
                    label={`${agents.finished.length} finished`}
                    muted
                  />
                ) : null}
              </SummarySection>
            );
          case "pull-requests": {
            const shown = allPullRequests
              ? pullRequests
              : activePullRequests.slice(0, SUMMARY_SECTION_LIMIT);
            return (
              <SummarySection key={section} title="Pull requests" count={activePullRequests.length}>
                {shown.map((pullRequest) => (
                  <PullRequestRow key={pullRequest.key} pullRequest={pullRequest} />
                ))}
                {pullRequests.length > shown.length ? (
                  <ViewAllRow onClick={() => setAllPullRequests(true)} />
                ) : allPullRequests && pullRequests.length > SUMMARY_SECTION_LIMIT ? (
                  <ViewAllRow label="Show less" onClick={() => setAllPullRequests(false)} />
                ) : null}
              </SummarySection>
            );
          }
        }
        return null;
      })}
    </div>
  );
}

function SummarySection(props: {
  readonly title: string;
  readonly count?: number;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={props.title}>
      <h2 className="m-0 flex gap-1.5 pb-[3px] text-[13px] leading-5 font-normal text-(--text-2)">
        {props.title}
        {props.count !== undefined ? (
          <span className="text-(--text-3) tabular-nums">{props.count}</span>
        ) : null}
      </h2>
      {props.children}
    </section>
  );
}

const rowClassName =
  "-mx-2 flex min-h-8 w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 rounded-(--r-row) px-2 text-start text-(--text) hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

function SummaryRow(props: { readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <button type="button" className={rowClassName} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

function ViewAllRow(props: { readonly onClick: () => void; readonly label?: string }) {
  return (
    <button
      type="button"
      className={cn(rowClassName, "text-(--text-3) opacity-80 hover:opacity-100")}
      onClick={props.onClick}
    >
      <span className="min-w-0 flex-1 truncate">{props.label ?? "View all"}</span>
    </button>
  );
}

function PullRequestRow({ pullRequest }: { readonly pullRequest: SummaryPullRequest }) {
  const open = () => {
    const api = readLocalApi();
    if (api) void api.shell.openExternal(pullRequest.url);
    else window.open(pullRequest.url, "_blank", "noopener,noreferrer");
  };
  return (
    <button
      type="button"
      className={rowClassName}
      onClick={open}
      aria-label={`${pullRequest.title}, #${pullRequest.number}, ${pullRequest.label}`}
    >
      <PullRequestGlyph />
      <span className={cn("min-w-0 flex-1 truncate", !pullRequest.active && "text-(--text-3)")}>
        {pullRequest.title}
      </span>
      <span className="shrink-0 whitespace-nowrap text-(--text-3) tabular-nums">
        {pullRequest.label}
      </span>
    </button>
  );
}

/** The design's pull request glyph (Icons board). Swap for the shared icon once it exists. */
function PullRequestGlyph() {
  return (
    <svg
      aria-hidden
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.69"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="block shrink-0 text-(--text-2)"
    >
      <path d="M6 7V17M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM20 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 17V9Q18 5 14 5H11" />
    </svg>
  );
}

function AgentsLine(props: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly label: string;
  readonly muted?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex h-8 items-center gap-2.5",
        props.muted ? "text-(--text-2)" : "text-(--text)",
      )}
    >
      <span aria-hidden className="flex gap-[3px]">
        {props.threads.slice(0, AGENT_MARKS_MAX).map((thread) => (
          <ProjectMark
            key={thread.id}
            project={{ id: thread.id, title: thread.title }}
            className="size-[17px]"
          />
        ))}
      </span>
      {props.label}
    </div>
  );
}
