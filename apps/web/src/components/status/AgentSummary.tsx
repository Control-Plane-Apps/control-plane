import type {
  AgentSummarySubagent,
  SummaryPullRequest,
} from "@t3tools/client-runtime/state/projectSummary";
import { GitBranchIcon, PullRequestIcon } from "~/icons";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

// The Summary beside an agent thread: its changes, its pull request and its
// subagents. Sections with nothing in them are left out, heading and all.

export interface AgentSummaryProps {
  readonly changes: { readonly branch: string | null; readonly fileCount: number } | null;
  readonly pullRequest: (SummaryPullRequest & { readonly detail: string }) | null;
  readonly subagents: ReadonlyArray<AgentSummarySubagent>;
  readonly onOpenChanges: (() => void) | null;
  readonly onOpenPullRequest: (() => void) | null;
  readonly onOpenSubagents: () => void;
}

const SUBAGENT_DETAIL: Record<AgentSummarySubagent["state"], string> = {
  working: "",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

export function AgentSummary(props: AgentSummaryProps) {
  const { changes, pullRequest, subagents } = props;
  const empty = changes === null && pullRequest === null && subagents.length === 0;
  return (
    <section
      aria-label="Summary"
      className="flex h-full min-h-0 flex-col overflow-y-auto bg-(--surface) text-sm"
    >
      <div className="flex flex-col gap-5 px-5 pt-2 pb-5 text-[13px] leading-5">
        {empty ? <p className="m-0 text-(--text-3)">Nothing to show yet.</p> : null}
        {changes !== null ? (
          <Section title="Changes">
            <Row onClick={props.onOpenChanges}>
              <GitBranchIcon aria-hidden className="size-4 shrink-0 text-(--text-2)" />
              <span className="min-w-0 flex-1 truncate">{changes.branch ?? "Working tree"}</span>
              <Meta>{changes.fileCount === 1 ? "1 file" : `${changes.fileCount} files`}</Meta>
            </Row>
          </Section>
        ) : null}
        {pullRequest !== null ? (
          <Section title="Pull request">
            <Row onClick={props.onOpenPullRequest}>
              <PullRequestIcon aria-hidden className="size-4 shrink-0 text-(--text-2)" />
              <span className="min-w-0 flex-1 truncate">
                #{pullRequest.number} {pullRequest.title}
              </span>
              <Meta>{pullRequest.detail}</Meta>
            </Row>
          </Section>
        ) : null}
        {subagents.length > 0 ? (
          <Section title="Subagents">
            {subagents.map((agent) => (
              <Row key={agent.id} onClick={props.onOpenSubagents}>
                {agent.state === "working" ? (
                  <span role="img" aria-label="Working" className="dot-working mx-px shrink-0" />
                ) : null}
                <span className="min-w-0 flex-1 truncate">
                  {agent.state === "working" ? (
                    <span className="text-shimmer">{agent.title}</span>
                  ) : (
                    agent.title
                  )}
                </span>
                <Meta>{SUBAGENT_DETAIL[agent.state]}</Meta>
              </Row>
            ))}
          </Section>
        ) : null}
      </div>
    </section>
  );
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-label={props.title}>
      <h2 className="m-0 pb-[3px] text-[13px] leading-5 font-normal text-(--text-2)">
        {props.title}
      </h2>
      {props.children}
    </section>
  );
}

function Meta({ children }: { readonly children: ReactNode }) {
  return (
    <span className="shrink-0 whitespace-nowrap text-(--text-3) tabular-nums">{children}</span>
  );
}

function Row(props: { readonly onClick: (() => void) | null; readonly children: ReactNode }) {
  const className =
    "-mx-2 flex min-h-8 w-[calc(100%+1rem)] items-center gap-2.5 rounded-row px-2 text-start text-(--text)";
  if (props.onClick === null) return <div className={className}>{props.children}</div>;
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={cn(
        className,
        "cursor-pointer hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      )}
    >
      {props.children}
    </button>
  );
}
