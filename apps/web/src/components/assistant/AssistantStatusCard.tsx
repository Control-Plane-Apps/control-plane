import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { statusKindSince, type AssistantStatusBoard, type ProjectStatus } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useId, useState, useMemo } from "react";

import { cn } from "~/lib/utils";
import { useThreadShellsForProjectRefs } from "~/state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DecisionAge } from "../status/DecisionAge";
import { describeLiveAgent } from "../status/projectStatus.logic";
import { StatusRowDetails, useStatusAutomation } from "../status/StatusRowDetails";
import { StatusRowReply } from "../status/StatusRowReply";
import { AssistantProjectTag } from "./AssistantProjectTag";

type CardSource = Pick<
  AssistantStatusBoard,
  "projectId" | "environmentId" | "projectTitle" | "mark"
>;
type DetailsProps = {
  source: CardSource;
  status: ProjectStatus;
  now: number;
  id: string;
  summary?: string;
};

function ConnectedDetails(props: DetailsProps) {
  const { environmentId, projectId } = props.source;
  const projectRefs = useMemo(
    () => [scopeProjectRef(environmentId, projectId)],
    [environmentId, projectId],
  );
  const threads = useThreadShellsForProjectRefs(projectRefs);
  const navigate = useNavigate();
  const automationFor = useStatusAutomation(environmentId, projectId);
  const liveAgents = (props.status.agents ?? []).flatMap((threadId) => {
    const live = describeLiveAgent(
      threads.find((thread) => thread.id === threadId) ?? null,
      props.now,
    );
    return live ? [{ threadId, ...live }] : [];
  });
  return (
    <StatusRowDetails
      {...props}
      liveAgents={liveAgents}
      automation={automationFor(props.status)}
      onOpenThread={(threadId) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
        })
      }
    />
  );
}

export function AssistantStatusCard({
  source,
  status,
  now,
  direct,
  ask,
  machine,
  first = true,
  onReply,
  children,
  decision,
}: {
  source: CardSource;
  status: ProjectStatus;
  now: number;
  direct: boolean;
  ask: string;
  machine?: string;
  first?: boolean;
  onReply?: () => void;
  children: ReactNode;
  decision?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const details = {
    source,
    status,
    now,
    id,
    ...(ask === status.summary ? {} : { summary: status.summary }),
  };
  return (
    <li
      className={cn("group/row px-3.5 py-3", !first && "border-t border-border")}
      data-testid={decision ? "assistant-needs-you-row" : undefined}
    >
      <div className="relative flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? id : undefined}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-(--r-row) text-start text-xs text-muted-foreground hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={() => setExpanded(!expanded)}
        >
          <AssistantProjectTag
            project={{ id: source.projectId, title: source.projectTitle, mark: source.mark }}
          />
          <span
            className={cn(
              "min-w-0 font-medium text-foreground",
              expanded ? "break-words" : "truncate",
            )}
          >
            {status.title}
          </span>
          <DecisionAge openedAt={statusKindSince(status)} now={now} />
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "hidden size-3.5 shrink-0 text-(--text-3) group-hover/row:block group-focus-within/row:block [@media(hover:none)]:block",
              expanded && "block rotate-90",
            )}
          />
        </button>
        {onReply && (
          <div className="relative flex h-0 items-center">
            <StatusRowReply title={status.title} onReply={onReply} />
          </div>
        )}
      </div>
      {machine && <p className="mt-1 text-xs text-muted-foreground">{machine}</p>}
      <p className={cn("mb-2 text-sm text-foreground", decision ? "mt-1.5 leading-snug" : "mt-2")}>
        {ask}
      </p>
      {children}
      {expanded && (
        <div className="pt-2">
          {direct ? (
            <ConnectedDetails {...details} />
          ) : (
            <StatusRowDetails {...details} unavailableAgents={status.agents ?? []} />
          )}
        </div>
      )}
    </li>
  );
}
