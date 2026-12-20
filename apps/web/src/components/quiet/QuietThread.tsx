import type { QuietDecision, QuietRevision, QuietThreadState } from "@t3tools/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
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
    projectName ? <span className="text-(--text-3)">{projectTitle ?? projectName(projectId)} · </span> : null;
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
          {projectName &&
            !item.text.startsWith((item.projectTitle ?? projectName(item.projectId)) + ":") &&
            label(item.projectId, item.projectTitle)}
          {item.text}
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

export function QuietThread(props: QuietProps) {
  const { state, conversation, onRead } = props;
  const [revealed, setRevealed] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const content = useRef<HTMLElement>(null);
  const hasUpdate = state.decisions.length + state.items.length + state.history.length > 0;
  const unread = state.revision > state.readRevision;
  const compact =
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
  return (
    <div className="mx-auto w-full max-w-(--msg-width) py-3 text-[15px] leading-6 wrap-anywhere text-(--text)">
      <Activity {...props} />
      <span className="sr-only" role="status">
        {unread && hasUpdate ? `Update ${state.revision}, ${state.decisions.length} decisions` : ""}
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
            {state.decisions.length === 0 && state.items.length === 0 && (
              <p className="text-sm text-(--text-2)">Previous update</p>
            )}
            <Revision
              snapshot={state}
              projectName={props.projectName}
              openDecision={props.openDecision}
            />
            <div className="mt-2 flex gap-3 text-xs text-(--text-3)">
              <span>Updated {timestamp(state.updatedAt)}</span>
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
          </article>
        ))}
    </div>
  );
}
