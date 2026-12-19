import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  groupSummaryWaiting,
  SUMMARY_SECTION_LIMIT,
  SUMMARY_WORK_GROUP_LABEL,
  summaryAgeLong,
  summaryAgeShort,
  summaryAgents,
  summaryAllWork,
  summaryAsksForUpdate,
  summaryItemAgents,
  summaryPageBackLabel,
  summaryPageParent,
  summaryPullRequests,
  type SummaryPage,
} from "@t3tools/client-runtime/state/projectSummary";
import {
  statusKindOf,
  statusKindSince,
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { type ReactNode, useEffect, useMemo, useState } from "react";

import { ChevronLeftIcon } from "~/icons";
import { cn } from "../../lib/utils";
import { ProjectMark } from "../ProjectMark";
import {
  PullRequestRow,
  SummaryMeta,
  SummaryRow,
  SummarySection,
  ViewAllRow,
} from "./ProjectSummary";
import { useSummaryBackStore } from "./summaryBackStore";
import { YourMoveActions } from "./YourMoveActions";

// What a Summary row opens: that one item, the items waiting on one thing,
// all work, or the agents. The panel title becomes the way back.

/**
 * The open Summary page for one thread's panel, or null for the Summary
 * itself. Registers the way back with the panel title, and says when the
 * page must draw its own back row (Summary shown among other tabs).
 */
export function useSummaryPages(threadKey: string | null) {
  const [state, setState] = useState<{
    readonly key: string | null;
    readonly page: SummaryPage | null;
  }>({ key: threadKey, page: null });
  // Another thread's panel starts on its Summary.
  const page = state.key === threadKey ? state.page : null;
  const open = (next: SummaryPage | null) => setState({ key: threadKey, page: next });
  const back = () =>
    setState((current) => ({
      key: current.key,
      page: current.page === null ? null : summaryPageParent(current.page),
    }));
  const label = page === null ? null : summaryPageBackLabel(page);
  useEffect(() => {
    if (label === null || threadKey === null) return;
    useSummaryBackStore.getState().set({
      threadKey,
      label,
      onBack: () =>
        setState((current) => ({
          key: current.key,
          page: current.page === null ? null : summaryPageParent(current.page),
        })),
    });
    return () => {
      if (useSummaryBackStore.getState().back?.threadKey === threadKey)
        useSummaryBackStore.getState().set(null);
    };
  }, [label, threadKey]);
  const titleThreadKey = useSummaryBackStore((store) => store.titleThreadKey);
  return {
    page,
    open,
    back,
    backLabel: label,
    inlineBack: label !== null && (threadKey === null || titleThreadKey !== threadKey),
  };
}

/** The way back drawn inside the panel, when its header shows other tabs. */
export function SummaryInlineBack(props: { readonly label: string; readonly onBack: () => void }) {
  return (
    <div className="px-3 pt-2">
      <button
        type="button"
        aria-label={`Back to ${props.label}`}
        onClick={props.onBack}
        className="-ms-1 flex h-8 cursor-pointer items-center gap-1 rounded-pill ps-1 pe-3 text-sm font-medium text-(--text-2) hover:bg-(--hover) hover:text-(--text) focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <ChevronLeftIcon aria-hidden className="size-4" />
        {props.label}
      </button>
    </div>
  );
}

export interface SummaryPageActions {
  /** Ask about this: tags the item in the composer. */
  readonly onAsk: (status: ProjectStatus) => void;
  /** Ask for an update: the same tag with a short question. */
  readonly onAskForUpdate: (status: ProjectStatus) => void;
  readonly onOpenThread: (threadId: string) => void;
  /** Where Done, Open link and Add to Tasks send a Needs you item; null hides them. */
  readonly yourMove: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId;
  } | null;
}

/**
 * The open page. Falls back to the Summary (null) when its item or group is
 * gone, for example after the coordinator cleared it.
 */
export function SummaryPageView(props: {
  readonly page: SummaryPage;
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly coordinatorThreadId: string | null;
  readonly now: number;
  readonly actions: SummaryPageActions;
  readonly onOpen: (page: SummaryPage | null) => void;
}) {
  const { page, statuses, now, onOpen } = props;
  const missing = summaryPageMissing(page, statuses);
  useEffect(() => {
    if (missing) onOpen(null);
  }, [missing, onOpen]);
  if (missing) return null;
  switch (page.kind) {
    case "item":
      return (
        <SummaryItemPage
          status={statuses.find((status) => status.id === page.statusId)!}
          threads={props.threads}
          now={now}
          actions={props.actions}
        />
      );
    case "group":
      return (
        <SummaryGroupPage
          label={page.label}
          statuses={statuses}
          now={now}
          onOpenItem={(statusId) => onOpen({ kind: "item", statusId, fromGroup: page.label })}
        />
      );
    case "all":
      return (
        <SummaryAllPage
          statuses={statuses}
          now={now}
          onOpenItem={(statusId) => onOpen({ kind: "item", statusId })}
        />
      );
    case "agents":
      return (
        <SummaryAgentsPage
          threads={props.threads}
          coordinatorThreadId={props.coordinatorThreadId}
          now={now}
          onOpenThread={props.actions.onOpenThread}
        />
      );
  }
}

function summaryPageMissing(page: SummaryPage, statuses: ReadonlyArray<ProjectStatus>): boolean {
  if (page.kind === "item") return !statuses.some((status) => status.id === page.statusId);
  if (page.kind === "group")
    return !groupSummaryWaiting(statuses).some((group) => group.label === page.label);
  return false;
}

export function PageBody(props: { readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-5 px-5 pt-2 pb-5 text-[13px] leading-5">{props.children}</div>
  );
}

export function PageHeading(props: { readonly title: string; readonly text?: string | undefined }) {
  return (
    <div>
      <h1 className="m-0 text-[17px] leading-6 font-semibold text-pretty text-(--text)">
        {props.title}
      </h1>
      {props.text ? (
        <p className="mt-1.5 mb-0 text-sm leading-[22px] text-pretty text-(--text)">{props.text}</p>
      ) : null}
    </div>
  );
}

export const summaryPillClassName =
  "h-8 cursor-pointer rounded-pill px-3.5 text-[13px] leading-5 font-medium whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** One item: where it stands, who is on it, what it waits on. */
function SummaryItemPage(props: {
  readonly status: ProjectStatus;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: number;
  readonly actions: SummaryPageActions;
}) {
  const { status, now, actions } = props;
  const kind = statusKindOf(status);
  const threadsById = useMemo(
    () => new Map(props.threads.map((thread) => [String(thread.id), thread])),
    [props.threads],
  );
  const agents = summaryItemAgents(status.agents, threadsById);
  const pullRequest = useMemo(() => {
    const all = summaryPullRequests(agents.map((agent) => agent.thread));
    return all.find((candidate) => candidate.active) ?? all[0] ?? null;
  }, [agents]);
  if (kind === "your-move") {
    return (
      <PageBody>
        <PageHeading title={status.title} text={status.action ?? status.summary} />
        {actions.yourMove !== null ? (
          <YourMoveActions {...actions.yourMove} status={status} variant="page" />
        ) : null}
      </PageBody>
    );
  }
  const asksForUpdate = summaryAsksForUpdate(status, now);
  return (
    <PageBody>
      <PageHeading title={status.title} text={status.summary} />
      {agents.length > 0 ? (
        <SummarySection title="Agents">
          {agents.map(({ thread, working, since }) => (
            <SummaryRow key={thread.id} onClick={() => actions.onOpenThread(thread.id)}>
              <ProjectMark
                project={{ id: thread.id, title: thread.title }}
                className="size-4 shrink-0"
              />
              <span className="min-w-0 flex-1 truncate">
                {working ? <span className="text-shimmer">{thread.title}</span> : thread.title}
              </span>
              <SummaryMeta>{working ? summaryAgeShort(since, now) : "Done"}</SummaryMeta>
            </SummaryRow>
          ))}
        </SummarySection>
      ) : null}
      {pullRequest !== null ? (
        <SummarySection title="Pull request">
          <PullRequestRow pullRequest={pullRequest} withNumber />
        </SummarySection>
      ) : null}
      {kind === "waiting" && status.waitingOn ? (
        <SummarySection title="Waiting on">
          <div className="flex min-h-8 items-center gap-2.5 text-(--text)">
            <span className="min-w-0 flex-1">{status.waitingOn}</span>
            <span className="shrink-0 text-(--text-3)">
              {summaryAgeLong(statusKindSince(status), now)}
            </span>
          </div>
        </SummarySection>
      ) : null}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className={cn(summaryPillClassName, "bg-(--surface-3) text-(--text) hover:bg-(--hover)")}
          onClick={() => (asksForUpdate ? actions.onAskForUpdate(status) : actions.onAsk(status))}
        >
          {asksForUpdate ? "Ask for an update" : "Ask about this"}
        </button>
      </div>
    </PageBody>
  );
}

/** Everything waiting on one thing, one line each. */
function SummaryGroupPage(props: {
  readonly label: string;
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly now: number;
  readonly onOpenItem: (statusId: string) => void;
}) {
  const members = useMemo(() => {
    const group = groupSummaryWaiting(props.statuses).find((item) => item.label === props.label);
    const ids = new Set(group?.statusIds ?? []);
    return props.statuses.filter((status) => ids.has(status.id));
  }, [props.label, props.statuses]);
  return (
    <PageBody>
      <PageHeading title={props.label} />
      <div className="-mt-2.5">
        {members.map((status) => (
          <SummaryRow key={status.id} onClick={() => props.onOpenItem(status.id)}>
            <span className="min-w-0 flex-1 truncate">{status.title}</span>
            <SummaryMeta>{summaryAgeShort(statusKindSince(status), props.now)}</SummaryMeta>
          </SummaryRow>
        ))}
      </div>
    </PageBody>
  );
}

/** View all: every piece of work, one line per item. */
function SummaryAllPage(props: {
  readonly statuses: ReadonlyArray<ProjectStatus>;
  readonly now: number;
  readonly onOpenItem: (statusId: string) => void;
}) {
  const groups = useMemo(() => summaryAllWork(props.statuses), [props.statuses]);
  const [allFinished, setAllFinished] = useState(false);
  return (
    <PageBody>
      {groups.map(({ group, statuses }) => {
        const shown =
          group === "finished" && !allFinished
            ? statuses.slice(0, SUMMARY_SECTION_LIMIT)
            : statuses;
        return (
          <SummarySection
            key={group}
            title={SUMMARY_WORK_GROUP_LABEL[group]}
            count={statuses.length}
          >
            {shown.map((status) => (
              <SummaryRow key={status.id} onClick={() => props.onOpenItem(status.id)}>
                <span className="min-w-0 flex-1 truncate">
                  {group === "working" ? (
                    <span className="text-shimmer">{status.title}</span>
                  ) : (
                    status.title
                  )}
                </span>
                {group === "queued" ? null : (
                  <SummaryMeta>{summaryAgeShort(statusKindSince(status), props.now)}</SummaryMeta>
                )}
              </SummaryRow>
            ))}
            {shown.length < statuses.length ? (
              <ViewAllRow onClick={() => setAllFinished(true)} />
            ) : null}
          </SummarySection>
        );
      })}
    </PageBody>
  );
}

/** The Project's agents; one opens its chat. */
function SummaryAgentsPage(props: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly coordinatorThreadId: string | null;
  readonly now: number;
  readonly onOpenThread: (threadId: string) => void;
}) {
  const agents = useMemo(
    () => summaryAgents(props.threads, props.coordinatorThreadId),
    [props.coordinatorThreadId, props.threads],
  );
  const sections = [
    { title: "Working", threads: agents.working, working: true },
    { title: "Failed", threads: agents.failed, working: false },
    { title: "Finished", threads: agents.finished, working: false },
  ].filter((section) => section.threads.length > 0);
  return (
    <PageBody>
      {sections.map((section) => (
        <SummarySection key={section.title} title={section.title} count={section.threads.length}>
          {section.threads.map((thread) => {
            const turn = thread.latestTurn;
            const since = section.working
              ? (turn?.startedAt ?? turn?.requestedAt ?? null)
              : (turn?.completedAt ?? null);
            return (
              <SummaryRow key={thread.id} onClick={() => props.onOpenThread(thread.id)}>
                <ProjectMark
                  project={{ id: thread.id, title: thread.title }}
                  className="size-4 shrink-0"
                />
                <span className="min-w-0 flex-1 truncate">
                  {section.working ? (
                    <span className="text-shimmer">{thread.title}</span>
                  ) : (
                    thread.title
                  )}
                </span>
                <SummaryMeta>{summaryAgeShort(since, props.now)}</SummaryMeta>
              </SummaryRow>
            );
          })}
        </SummarySection>
      ))}
    </PageBody>
  );
}
