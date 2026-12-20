import { summaryAgeShort } from "@t3tools/client-runtime/state/projectSummary";
import { ProjectMark } from "../ProjectMark";
import {
  quietRevisionText,
  quietHasStopHistory,
  quietVisibleItemLabel,
  quietStopList,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  QuestionsIcon,
  ProblemIcon,
  TriangleAlertIcon,
} from "~/icons";
import type {
  QuietSummaryItem,
  QuietDecision,
  QuietRevision,
  QuietThreadState,
} from "@t3tools/contracts";
import { useEffect, useLayoutEffect, type ReactNode, useMemo, useRef, useState } from "react";
import type { quietTimeline } from "./quietThread.logic";

function timestamp(value: string) {
  const date = new Date(value);
  return (
    <time dateTime={value} aria-label={date.toLocaleString()}>
      {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </time>
  );
}

interface QuietProps {
  state: QuietThreadState;
  timeline: ReturnType<typeof quietTimeline>;
  conversation: boolean;
  draftRevision?: number | undefined;
  projectName?: ((id: string) => string) | undefined;
  now?: number;
  ownerAction?: (item: QuietSummaryItem) => (() => void) | undefined;
  openThread: (id: string) => void;
  openDecision: (target: QuietDecision, order: readonly QuietDecision[]) => void;
  onRead?: (revision: number) => void;
}

function Activity({ state, timeline, openThread }: QuietProps) {
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const active = state.activeCount > 0;
  const last = state.activity.at(-1);
  if (!active && !last && !timeline.hidden.length && !timeline.details.length) return null;
  return (
    <details
      className="mb-4 text-sm text-(--text-3)"
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary className="w-fit cursor-pointer">
        <span className={active ? "text-shimmer" : undefined}>
          {active ? "Coordinating work" : "Activity"}
        </span>
        {active && <span className="ms-2 text-xs">{state.activeCount} active</span>}
      </summary>
      {expanded && (
        <div
          className="mt-2 max-h-72 overflow-auto overscroll-contain rounded-lg bg-(--surface-2) px-3 py-2 text-(--text-2)"
          tabIndex={0}
          role="region"
          aria-label="Work activity"
        >
          {last && <p>Last confirmed activity {timestamp(last.at)}</p>}
          <ol className="space-y-2">
            {state.activity.map((event) => (
              <li key={event.id}>
                {timestamp(event.at)} · {event.source} · {event.action}
                {event.result && <p className="whitespace-pre-wrap">{event.result}</p>}
                {event.threadId && (
                  <button
                    type="button"
                    className="cursor-pointer underline"
                    onClick={() => {
                      if (event.threadId) openThread(event.threadId);
                    }}
                  >
                    View thread
                  </button>
                )}
              </li>
            ))}
          </ol>
          {(timeline.hidden.length > 0 || timeline.details.length > 0) && (
            <details className="mt-2" onToggle={(e) => setShowRaw(e.currentTarget.open)}>
              <summary className="cursor-pointer">Conversation details</summary>
              {showRaw &&
                timeline.hidden.map((message) => (
                  <p key={message.id} className="mt-2 whitespace-pre-wrap">
                    {timestamp(message.createdAt)} ·{" "}
                    {message.source?.kind === "agent"
                      ? (message.source.threadTitle ?? "Agent")
                      : message.role}{" "}
                    · {message.text}
                  </p>
                ))}
              {showRaw &&
                timeline.details.map((entry) => (
                  <p key={entry.id} className="mt-2 whitespace-pre-wrap">
                    {timestamp(entry.createdAt)} · {entry.label} {entry.detail ?? entry.command}
                  </p>
                ))}
            </details>
          )}
        </div>
      )}
    </details>
  );
}

function urgent(item: QuietRevision["items"][number]) {
  return (
    [
      "blocked",
      "blocking",
      "risk",
      "hold",
      "safety",
      "release-hold",
      "your-move",
      "delayed",
      "failed",
    ].includes(item.kind) || item.id.startsWith("handoff:")
  );
}

function Revision({
  snapshot,
  projectName,
  openDecision,
}: {
  snapshot: QuietRevision;
  projectName: QuietProps["projectName"];
  openDecision?: QuietProps["openDecision"];
}) {
  const [showAll, setShowAll] = useState(false);
  const count = snapshot.decisions.length;
  const total = count + snapshot.items.length;
  const limit = showAll ? total : 3;
  const items = snapshot.items.filter((item, index) => index < limit - count || urgent(item));
  const hidden = total - Math.min(3, count) - items.length;
  const label = (projectId: string, projectTitle?: string) =>
    projectName ? (
      <span className="text-(--text-3)">{projectTitle ?? projectName(projectId)} · </span>
    ) : null;
  return (
    <>
      {count > 0 && (
        <>
          <strong className="font-semibold">
            {count} {count === 1 ? "decision" : "decisions"} for you
          </strong>
          <ol className="mt-2 list-decimal space-y-2 ps-5">
            {snapshot.decisions.slice(0, limit).map((decision) => (
              <li key={decision.id} className="[overflow-wrap:anywhere]">
                {openDecision ? (
                  <button
                    className="max-w-full cursor-pointer align-top text-start hover:underline focus-visible:underline"
                    type="button"
                    onClick={() => openDecision(decision, snapshot.decisions)}
                  >
                    {label(decision.projectId, decision.projectTitle)}
                    {decision.question}
                  </button>
                ) : (
                  <>
                    {label(decision.projectId, decision.projectTitle)}
                    {decision.question}{" "}
                    <span className="text-(--text-2)">
                      {decision.recommendation}
                      {decision.answer && <> ({decision.answer})</>}
                    </span>
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {items.map((item) => (
        <p key={item.id} className="mt-3 first:mt-0">
          {projectName
            ? quietRevisionText(
                { kind: item.kind, text: item.title ?? item.text },
                item.projectTitle ?? projectName(item.projectId),
              )
            : quietRevisionText(item)}
          {item.url && /^https?:\/\//i.test(item.url) && (
            <>
              {" "}
              <a href={item.url} target="_blank" rel="noreferrer" className="underline">
                View details
              </a>
            </>
          )}
        </p>
      ))}
      {(showAll || hidden > 0) && (
        <button
          type="button"
          aria-expanded={showAll}
          className="mt-2 cursor-pointer text-sm text-(--text-2) hover:underline"
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? "Show less" : `Show ${hidden} more`}
        </button>
      )}
    </>
  );
}

function ActionRow({
  item,
  title,
  age,
  ownerAction,
}: {
  item: QuietSummaryItem;
  title: string;
  age: string;
  ownerAction: QuietProps["ownerAction"];
}) {
  const [open, setOpen] = useState(false);
  const owner = open ? ownerAction?.(item) : undefined;
  const waiting = item.kind === "waiting";
  const label = item.title ?? item.text;
  const meta = waiting ? item.waitingOn : age;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-quiet-action={waiting ? undefined : ""}
        className="flex min-h-7 w-full items-center gap-2.5 rounded-md pe-2 text-start text-sm leading-5 hover:bg-(--surface-2) focus-visible:outline-offset-[-2px]"
      >
        {!waiting && (
          <ProjectMark
            project={{ id: item.projectId, title, mark: item.projectMark }}
            className="size-[18px]"
          />
        )}
        <span className={open ? "min-w-0 flex-1" : "min-w-0 flex-1 truncate"}>
          {!waiting && item.title ? title + " · " : ""}
          {label}
        </span>
        {meta && (
          <span
            className={
              open
                ? "max-w-[45%] text-end text-[13px] text-(--text-3) tabular-nums"
                : "max-w-[45%] truncate text-end text-[13px] text-(--text-3) tabular-nums"
            }
          >
            {meta}
          </span>
        )}
      </button>
      {open && (
        <div
          className={
            waiting
              ? "pb-2 pe-2 text-[13px] leading-5 text-(--text-2)"
              : "ps-7 pb-2 pe-2 text-[13px] leading-5 text-(--text-2)"
          }
        >
          <p>
            {title} · {timestamp(item.updatedAt)}
          </p>
          {item.url && /^https?:\/\//i.test(item.url) && (
            <a className="me-3 underline" href={item.url} target="_blank" rel="noreferrer">
              View details
            </a>
          )}
          {owner && (
            <button type="button" className="text-(--text) hover:underline" onClick={owner}>
              Open {title}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function WaitingProject({
  title,
  items,
  children,
}: {
  title: string;
  items: QuietRevision["items"];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const project = items[0]!;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-md pe-2 text-sm hover:bg-(--surface-2) focus-visible:outline-offset-[-2px]"
      >
        <ProjectMark
          project={{ id: project.projectId, title, mark: project.projectMark }}
          className="size-[18px]"
        />
        <span className="min-w-0 truncate">{title}</span>
        <Chevron aria-hidden className="size-[13px] shrink-0 text-(--text-3)" strokeWidth={2.1} />
        <span className="ms-auto text-[13px] text-(--text-3) tabular-nums">{items.length}</span>
      </button>
      {open && <div className="ms-7 text-sm text-(--text-2)">{children}</div>}
    </div>
  );
}

function StopList({
  state,
  projectName,
  ownerAction,
  now = Date.parse(state.updatedAt),
  openDecision,
  children,
}: QuietProps & { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const list = quietStopList(state, all);
  const more = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = more.current;
    if (!all || !button || button !== document.activeElement) return;
    const region = button.parentElement;
    const next = region?.querySelectorAll<HTMLButtonElement>("[data-quiet-action]")[5];
    if (!region || !next) return;
    next.focus({ preventScroll: true });
    const delta = next.getBoundingClientRect().bottom - region.getBoundingClientRect().bottom;
    if (delta > 0) region.scrollTop += delta;
  }, [all]);
  if (!list.line) return null;
  const lead = list.stops[0];
  const Glyph = lead?.kind === "risk" ? TriangleAlertIcon : lead ? ProblemIcon : QuestionsIcon;
  const openLead = open && lead ? ownerAction?.(lead) : undefined;
  const name = (item: QuietDecision | QuietRevision["items"][number]) =>
    item.projectTitle ?? projectName?.(item.projectId);
  const actionRow = (item: QuietSummaryItem) => (
    <ActionRow
      key={item.id}
      item={item}
      title={name(item) ?? "Project"}
      age={summaryAgeShort(item.since ?? item.updatedAt, now)}
      ownerAction={ownerAction}
    />
  );
  const itemRow = (item: QuietRevision["items"][number]) => (
    <p key={item.id}>
      {item.kind === "risk" && (
        <>
          <TriangleAlertIcon className="me-1 inline size-4" aria-hidden />
          <span className="sr-only">Risk · </span>
        </>
      )}
      {quietVisibleItemLabel(item, name(item))}
      {item.url && /^https?:\/\//i.test(item.url) && (
        <>
          {" "}
          <a className="underline" href={item.url} target="_blank" rel="noreferrer">
            View details
          </a>
        </>
      )}
    </p>
  );
  const Icon = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-label={list.accessibleLine}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center gap-2 text-sm text-(--text-2) hover:text-(--text)"
      >
        <Glyph aria-hidden className="size-4 shrink-0" />
        <span className={open ? "min-w-0 text-start text-(--text)" : "truncate text-(--text)"}>
          {list.line}
        </span>
        <Icon aria-hidden className="size-4 shrink-0" />
      </button>
      {open && (
        <div
          className="mt-1 flex max-h-[min(340px,45dvh)] flex-col gap-2 overflow-auto overscroll-contain px-0.5 py-1 select-text"
          tabIndex={0}
          role="region"
          aria-label="Outstanding work"
        >
          {lead && (
            <div className="flex items-center gap-3 text-[13px] text-(--text-3)">
              <span>
                {lead.kind === "risk" && "Risk · "}
                {timestamp(lead.updatedAt)}
              </span>
              {openLead && (
                <button type="button" className="text-(--text) hover:underline" onClick={openLead}>
                  Open {name(lead)}
                </button>
              )}
              {lead.url && /^https?:\/\//i.test(lead.url) && (
                <a className="underline" href={lead.url} target="_blank" rel="noreferrer">
                  View details
                </a>
              )}
            </div>
          )}
          {list.stops.slice(1).map(itemRow)}
          {!!list.need && (
            <h3 className="text-[13px] text-(--text-2)">
              Need you <span className="text-(--text-3)">{list.need}</span>
            </h3>
          )}
          {list.decisions.map((decision, index) => (
            <button
              type="button"
              key={decision.id}
              data-quiet-action=""
              className="flex min-h-7 shrink-0 items-center gap-2.5 pe-2 text-start text-sm hover:underline"
              onClick={() => openDecision(decision, state.decisions)}
            >
              <ProjectMark
                project={{
                  id: decision.projectId,
                  title: name(decision) ?? "Project",
                  mark: decision.projectMark,
                }}
                className="size-[18px]"
              />
              <span className="min-w-0 flex-1 truncate">
                {index + 1}. {name(decision)} · {decision.question}
              </span>
              <span className="text-[13px] text-(--text-3) tabular-nums">
                {summaryAgeShort(decision.openedAt, now)}
              </span>
            </button>
          ))}
          {list.moves.map(actionRow)}
          {!!list.remaining && (
            <button
              type="button"
              ref={more}
              aria-expanded={all}
              className="cursor-pointer text-start text-sm text-(--text-2)"
              onClick={() => setAll(!all)}
            >
              {all ? "Show less" : `Show ${list.remaining} more`}
            </button>
          )}
          {!!list.waiting && (
            <h3 className="text-[13px] text-(--text-2)">
              Waiting <span className="text-(--text-3)">{list.waiting}</span>
            </h3>
          )}
          <div>
            {Array.from(list.groups, ([key, items]) => (
              <WaitingProject key={key} title={name(items[0]!) ?? "Project"} items={items}>
                {items.map(actionRow)}
              </WaitingProject>
            ))}
          </div>
          {list.updates.map(itemRow)}
          {children}
        </div>
      )}
    </>
  );
}

export function QuietThread(props: QuietProps) {
  const { state, conversation, onRead } = props;
  const [revealed, setRevealed] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const content = useRef<HTMLElement>(null);
  const hasUpdate = state.decisions.length + state.items.length + state.history.length > 0;
  const unread = state.revision > state.readRevision;
  const assistant = !!props.projectName;
  const compact =
    !assistant &&
    conversation &&
    unread &&
    revealed !== state.revision &&
    !state.decisions.length &&
    !state.items.some(urgent);
  useEffect(() => {
    const element = content.current;
    if (
      !onRead ||
      !element ||
      !unread ||
      compact ||
      !hasUpdate ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    let visible = false;
    const read = () => {
      if (visible && document.visibilityState === "visible" && document.hasFocus())
        onRead(state.revision);
    };
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      read();
    });
    observer.observe(element);
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [onRead, unread, compact, hasUpdate, state.revision]);
  const revisions = useMemo(
    () => (history ? state.history.filter((r) => r.revision !== state.revision).toReversed() : []),
    [history, state.history, state.revision],
  );
  const historyControls = (
    <>
      <div className="mt-2 flex gap-3 text-xs text-(--text-3)">
        {!assistant && <span>Updated {timestamp(state.updatedAt)}</span>}
        {state.history.length > 0 && (
          <button
            type="button"
            aria-expanded={history}
            className="cursor-pointer hover:underline"
            onClick={() => setHistory(!history)}
          >
            Revision history
          </button>
        )}
      </div>
      {revisions.map((snapshot) => (
        <details className="mt-2 text-sm" key={snapshot.revision}>
          <summary className="cursor-pointer">
            Revision {snapshot.revision} · {timestamp(snapshot.updatedAt)}
          </summary>
          <Revision snapshot={snapshot} projectName={props.projectName} />
        </details>
      ))}
    </>
  );
  const assistantLine = assistant ? quietStopList(state).accessibleLine : undefined;
  if (
    assistantLine === "" &&
    !quietHasStopHistory(state) &&
    (props.draftRevision === undefined || props.draftRevision === state.revision)
  )
    return null;
  return (
    <div className="mx-auto w-full max-w-(--msg-width) py-3 text-[15px] leading-6 wrap-anywhere text-(--text)">
      {!assistant && <Activity {...props} />}
      <span className="sr-only" role="status">
        {unread && hasUpdate
          ? (assistantLine ?? `Update ${state.revision}, ${state.decisions.length} decisions`)
          : ""}
      </span>
      {props.draftRevision !== undefined && props.draftRevision !== state.revision && (
        <p role="status" className="mb-2 text-sm text-(--text-2)">
          Updated while you were typing. Numbered replies refer to revision {props.draftRevision}.
        </p>
      )}
      {hasUpdate &&
        (compact ? (
          <button
            type="button"
            className="cursor-pointer text-sm text-(--text-2) hover:underline"
            onClick={() => setRevealed(state.revision)}
          >
            Update ready · {timestamp(state.updatedAt)}
          </button>
        ) : (
          <article aria-label="Work summary" ref={content}>
            {assistant ? (
              <StopList {...props}>{historyControls}</StopList>
            ) : (
              <>
                {state.decisions.length === 0 && state.items.length === 0 && (
                  <p className="text-sm text-(--text-2)">Previous update</p>
                )}
                <Revision
                  snapshot={state}
                  projectName={props.projectName}
                  openDecision={props.openDecision}
                />
              </>
            )}
            {!assistantLine && historyControls}
          </article>
        ))}
    </div>
  );
}
