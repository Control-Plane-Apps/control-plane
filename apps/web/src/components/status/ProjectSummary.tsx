import type { SummaryPullRequest } from "@cp/client-runtime/state/projectSummary";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { PullRequestIcon } from "~/icons";
export function SummarySection(props: {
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

export function SummaryMeta({ children }: { readonly children: ReactNode }) {
  return (
    <span className="shrink-0 whitespace-nowrap text-(--text-3) tabular-nums">{children}</span>
  );
}

const rowClassName =
  "-mx-2 flex min-h-8 w-[calc(100%+1rem)] cursor-pointer items-center gap-2.5 rounded-row px-2 text-start text-(--text) hover:bg-(--hover) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

export function SummaryRow(props: {
  readonly onClick: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  if (props.onClick === undefined)
    return (
      <div className={cn(rowClassName, "cursor-default hover:bg-transparent")}>
        {props.children}
      </div>
    );
  return (
    <button type="button" className={rowClassName} onClick={props.onClick}>
      {props.children}
    </button>
  );
}

/** The black "Make decisions  N" pill; hidden while nothing is waiting and the deck is closed. */
export function MakeDecisionsButton(props: {
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  if (props.count === 0 && !props.open) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={props.open}
        onClick={props.onToggle}
        className={cn(
          "flex h-8 cursor-pointer items-center gap-2 rounded-pill ps-3.5 pe-3 font-medium whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          props.open
            ? "bg-(--selected) text-(--text)"
            : "bg-(--primary) text-(--on-primary) hover:opacity-90",
        )}
      >
        Make decisions
        <span className="font-normal tabular-nums opacity-60">{props.count}</span>
      </button>
    </div>
  );
}

export function ViewAllRow(props: { readonly onClick: () => void; readonly label?: string }) {
  return (
    <button
      type="button"
      className={cn(rowClassName, "text-(--text-faint) hover:text-(--text-3)")}
      onClick={props.onClick}
    >
      <span className="min-w-0 flex-1 truncate">{props.label ?? "View all"}</span>
    </button>
  );
}

export function PullRequestRow({
  pullRequest,
  withNumber = false,
}: {
  readonly pullRequest: SummaryPullRequest;
  readonly withNumber?: boolean;
}) {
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
      <PullRequestIcon aria-hidden className="size-4 shrink-0 text-(--text-2)" />
      <span className={cn("min-w-0 flex-1 truncate", !pullRequest.active && "text-(--text-3)")}>
        {withNumber ? `#${pullRequest.number} ${pullRequest.title}` : pullRequest.title}
      </span>
      <SummaryMeta>{pullRequest.label}</SummaryMeta>
    </button>
  );
}
