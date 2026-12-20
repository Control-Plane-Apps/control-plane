import { summaryAgeShort } from "@t3tools/client-runtime/state/projectSummary";
import { ProjectMark } from "../ProjectMark";
import {
  quietAssistantState,
  quietRevisionText,
  quietLine,
  quietSummary,
  quietVersions,
  quietVisibleItemLabel,
  quietStopList,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ClockIcon,
  AgentMessagesIcon,
  PauseCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  QuestionsIcon,
  ProblemIcon,
  ShieldIcon,
  WifiOffIcon,
  MonitorIcon,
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
  conversation: boolean;
  reading?: ((open: boolean) => void) | undefined;
  scrollCaretVisible?: boolean;
  projectName?: ((id: string) => string) | undefined;
  now?: number;
  ownerAction?: (item: QuietSummaryItem) => (() => void) | undefined;
  timeline?: ReturnType<typeof quietTimeline>;
  renderRows?: (entries: ReturnType<typeof quietTimeline>["tail"]) => ReactNode;
  openDecision: (target: QuietDecision, order: readonly QuietDecision[]) => void;
  onRead?: (revision: number) => void;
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

function AssistantItem({ item, project }: { item: QuietSummaryItem; project: string | undefined }) {
  return (
    <>
      {" "}
      {(item.kind === "risk" || item.kind === "safety") && (
        <>
          <ShieldIcon className="me-1 inline size-4 text-(--bad)" aria-hidden />
          <span className="sr-only">Risk · </span>
        </>
      )}
      {(item.kind === "hold" || item.kind === "release-hold") && (
        <>
          <PauseCircleIcon className="me-1 inline size-4 text-(--text-3)" aria-hidden />
          <span className="sr-only">Hold · </span>
        </>
      )}
      {quietVisibleItemLabel(item, project)}
    </>
  );
}

function Revision({
  snapshot,
  projectName,
  openDecision,
  lineTitle,
}: {
  snapshot: QuietRevision;
  projectName: QuietProps["projectName"];
  openDecision?: QuietProps["openDecision"];
  lineTitle?: string | undefined;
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
          <h3 className="text-[13px] text-(--text-2)">
            {count} {count === 1 ? "decision" : "decisions"} for you
          </h3>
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
          {!projectName && item.title && item.title !== item.text && item.title !== lineTitle && (
            <strong className="block font-semibold">{item.title}</strong>
          )}
          {projectName ? (
            <AssistantItem item={item} project={item.projectTitle ?? projectName(item.projectId)} />
          ) : (
            quietRevisionText(item)
          )}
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

function LineChevron({ open }: { open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden
      className={`size-[13px] shrink-0 motion-safe:transition-transform motion-safe:duration-150 ${open ? "rotate-90" : ""}`}
    />
  );
}

function LineGlyph({ line }: { line: ReturnType<typeof quietLine> }) {
  const className = line?.alarm ? "size-4 shrink-0 text-(--bad)" : "size-4 shrink-0";
  if (line?.item?.kind === "disconnected") return <WifiOffIcon aria-hidden className={className} />;
  if (line?.item?.kind === "your-move") return <MonitorIcon aria-hidden className={className} />;
  switch (line?.icon) {
    case "risk":
      return <ShieldIcon aria-hidden className={className} />;
    case "hold":
      return <PauseCircleIcon aria-hidden className="size-4 shrink-0 text-(--text-3)" />;
    case "question":
      return <QuestionsIcon aria-hidden className={className} />;
    case "running":
      return <AgentMessagesIcon aria-hidden className={className} />;
    case undefined:
      return <AgentMessagesIcon aria-hidden className={className} />;
    case "update":
      return <CheckIcon aria-hidden className={className} />;
    case "waiting":
    case "delay":
      return <ClockIcon aria-hidden className={className} />;
    default:
      return <ProblemIcon aria-hidden className={className} />;
  }
}

function useReading(open: boolean, reading?: ((open: boolean) => void) | undefined) {
  useLayoutEffect(() => {
    if (!reading || !open) return;
    reading(true);
    return () => {
      reading(false);
    };
  }, [reading, open]);
}

function StopList({
  reading,
  state,
  projectName,
  ownerAction,
  scrollCaretVisible,
  now = Date.parse(state.updatedAt),
  openDecision,
  children,
  historical,
}: QuietProps & { children: ReactNode; historical: boolean }) {
  const [open, setOpen] = useState(false);
  useReading(open, reading);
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

  const line = quietLine(state, true, now);
  if (!line) return null;
  const lead = line.item;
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
  const itemRow = (item: QuietRevision["items"][number]) => {
    const owner = ownerAction?.(item);
    return (
      <p key={item.id}>
        <AssistantItem item={item} project={name(item)} />
        {owner && (
          <button type="button" className="ms-2 text-sm hover:underline" onClick={owner}>
            Open {name(item)}
          </button>
        )}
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
  };

  return (
    <>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-label={line.unread ? line.text + ", unread" : line.text}
          onClick={() => setOpen(!open)}
          className="flex min-h-7 min-w-0 cursor-pointer items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--dot-done) text-sm text-(--text-2) hover:text-(--text)"
        >
          <LineGlyph line={line} />
          <span className={open ? "min-w-0 text-start text-(--text)" : "truncate text-(--text)"}>
            {line.visibleText}
          </span>
          {!scrollCaretVisible && line.unread && (
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--dot-done)" />
          )}
          <LineChevron open={open} />
        </button>
        {!historical && line.decision && (
          <button
            type="button"
            className="min-h-7 cursor-pointer text-[13px] font-medium hover:underline"
            onClick={() => openDecision(line.decision!, state.decisions)}
          >
            Answer
          </button>
        )}
      </div>
      {open && (
        <div
          className="mt-1 flex max-h-[min(340px,45dvh)] flex-col gap-2 overflow-auto overscroll-contain px-0.5 py-1 select-text"
          tabIndex={0}
          role="region"
          aria-label="Outstanding work"
        >
          {!historical && (
            <>
              {lead && (
                <div className="flex items-center gap-3 text-[13px] text-(--text-3)">
                  <span>{timestamp(lead.updatedAt)}</span>
                  {openLead && (
                    <button
                      type="button"
                      className="text-(--text) hover:underline"
                      onClick={openLead}
                    >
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
              {list.stops.filter((i) => i !== lead).map(itemRow)}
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
            </>
          )}
          {children}
        </div>
      )}
    </>
  );
}

export function QuietThread(props: QuietProps) {
  const { onRead, timeline } = props;
  const assistant = !!props.projectName;
  const state = useMemo(
    () => (assistant ? quietAssistantState(props.state) : props.state),
    [assistant, props.state],
  );
  const [open, setOpen] = useState(false);
  useReading(open, props.reading);
  const [selected, setSelected] = useState<number>();
  const versions = useMemo(() => quietVersions(state), [state]);
  const snapshot = versions.find((v) => v.revision === selected) ?? state;
  const index = versions.indexOf(snapshot);
  const latest = snapshot === state;
  const content = useRef<HTMLElement>(null);
  const unread = state.revision > state.readRevision;
  const line = quietLine(state, assistant, props.now);
  const start =
    state.activity.find((e) => e.action !== "Direct steer")?.at ?? versions[0]!.updatedAt;
  const compact =
    !assistant &&
    !open &&
    (props.conversation || !!(timeline?.lastSend && timeline.lastSend >= start));
  const hasUpdate = !!line || (!assistant && !!timeline?.tail.length);
  useEffect(() => {
    const element = content.current;
    if (
      props.scrollCaretVisible ||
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
  }, [onRead, unread, compact, hasUpdate, state.revision, props.scrollCaretVisible]);
  if (!hasUpdate) return null;
  const rows = timeline?.tail.filter((e) => latest || e.createdAt <= snapshot.updatedAt) ?? [];
  const pager = versions.length > 1 && (
    <div className="mt-1 -ms-2 flex items-center gap-0.5 text-[13px] text-(--text-3) tabular-nums">
      <button
        type="button"
        className="grid size-7 place-items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--dot-done) aria-disabled:opacity-40"
        aria-label="Earlier version"
        aria-disabled={!index}
        onClick={() => {
          if (index) setSelected(versions[index - 1]?.revision);
        }}
      >
        <ChevronLeftIcon className="size-3.5" />
      </button>
      <span aria-live="polite">
        {timestamp(snapshot.updatedAt)} · {index + 1} of {versions.length}
      </span>
      <button
        type="button"
        className="grid size-7 place-items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--dot-done) aria-disabled:opacity-40"
        aria-label="Later version"
        aria-disabled={latest}
        onClick={() => {
          if (!latest)
            setSelected(index + 2 === versions.length ? undefined : versions[index + 1]?.revision);
        }}
      >
        <ChevronRightIcon className="size-3.5" />
      </button>
    </div>
  );
  const summary = quietSummary(snapshot, line);
  const summaryDecisions =
    latest && line?.decision && summary.decisions.length === 1 ? [] : summary.decisions;
  return (
    <section
      ref={content}
      className="mx-auto w-full max-w-(--msg-width) py-3 text-[15px] leading-6 wrap-anywhere text-(--text)"
    >
      {assistant ? (
        <StopList {...props} state={state} historical={!latest}>
          {!latest && <Revision snapshot={snapshot} projectName={props.projectName} />}
          {pager}
        </StopList>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-expanded={open}
              aria-label={line ? line.text + (line.unread ? ", unread" : "") : undefined}
              onClick={() => {
                setOpen(!open);
                setSelected(undefined);
              }}
              className={`flex min-h-7 max-w-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--dot-done) items-center gap-2 text-start text-sm ${line?.ink ? "text-(--text)" : "text-(--text-3)"}`}
            >
              <LineGlyph line={line} />
              <span
                aria-live="polite"
                className={`${open ? "" : "truncate"} ${line?.icon === "running" ? "text-shimmer" : ""}`}
              >
                {line?.visibleText ?? "Coordinated work"}
              </span>
              {!props.scrollCaretVisible && line?.unread && (
                <span
                  aria-label="Unread"
                  className="size-1.5 shrink-0 rounded-full bg-(--dot-done)"
                />
              )}
              <LineChevron open={open} />
            </button>
            {latest && line?.decision && (
              <button
                type="button"
                className="min-h-7 cursor-pointer text-[13px] font-medium hover:underline"
                onClick={() => props.openDecision(line.decision!, state.decisions)}
              >
                Answer
              </button>
            )}
          </div>
          {!compact && (summary.items.length > 0 || summaryDecisions.length > 0 || open) && (
            <article aria-label="Work summary" className={latest ? "mt-2" : "mt-2 text-(--text-2)"}>
              <Revision
                snapshot={{ ...summary, decisions: summaryDecisions }}
                lineTitle={latest ? line?.item?.title : undefined}
                projectName={undefined}
                {...(latest ? { openDecision: props.openDecision } : {})}
              />
              {open && pager}
            </article>
          )}
          {open && rows.length > 0 && props.renderRows?.(rows)}
        </>
      )}
    </section>
  );
}
