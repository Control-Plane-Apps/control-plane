import { decisionValue, itemValue } from "./quietUpdates";
import type { QuietDecision, QuietRevision, QuietThreadState } from "@t3tools/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

function timestamp(value: string) {
  const date = new Date(value);
  return (
    <time dateTime={value} aria-label={date.toLocaleString()}>
      {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </time>
  );
}

export interface QuietProps {
  state: QuietThreadState;
  latestSnapshot?: QuietRevision | undefined;
  conversation: boolean;
  draftRevision?: number | undefined;
  projectName?: ((id: string) => string) | undefined;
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

function Revision({
  snapshot,
  projectName,
  openDecision,
  current,
}: {
  snapshot: QuietRevision;
  projectName: QuietProps["projectName"];
  openDecision?: QuietProps["openDecision"];
  current?: QuietThreadState;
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
            {count} {count === 1 ? "decision" : "decisions"}
          </strong>
          <ol className="mt-2 list-decimal space-y-2 ps-5">
            {snapshot.decisions.slice(0, limit).map((decision) => {
              const index =
                current?.decisions.findIndex((d) => decisionValue(d) === decisionValue(decision)) ??
                -1;
              return (
                <li
                  value={index >= 0 ? index + 1 : undefined}
                  key={decision.id}
                  className={
                    index < 0 ? "list-none [overflow-wrap:anywhere]" : "[overflow-wrap:anywhere]"
                  }
                >
                  {openDecision && current && index >= 0 ? (
                    <button
                      className="max-w-full cursor-pointer align-top text-start hover:underline focus-visible:underline"
                      type="button"
                      onClick={() => openDecision(decision, current.decisions)}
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
              );
            })}
          </ol>
        </>
      )}
      {items.map((item) => (
        <p key={item.id} className="mt-3 first:mt-0">
          {item.kind === "hold" && (
            <span className="text-(--text-3)">
              {current &&
              [current, ...current.history].every(
                (revision) =>
                  revision.revision <= snapshot.revision ||
                  revision.items.some((i) => itemValue(i) === itemValue(item)),
              )
                ? "On hold"
                : "Previous hold"}{" "}
              ·{" "}
            </span>
          )}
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

export function QuietThread(props: QuietProps & { snapshot?: QuietRevision }) {
  const { state, conversation, onRead } = props;
  const snapshot = props.snapshot ?? state;
  const latest = !props.latestSnapshot || snapshot === props.latestSnapshot;
  const [revealed, setRevealed] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const content = useRef<HTMLElement>(null);
  const hasUpdate = state.decisions.length + state.items.length + state.history.length > 0;
  const unread = latest && state.revision > state.readRevision;
  const compact =
    conversation &&
    snapshot.revision === state.revision &&
    unread &&
    revealed !== state.revision &&
    !snapshot.decisions.length &&
    !snapshot.items.some(urgent);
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
      {latest && state.activeCount > 0 && (
        <p className="mb-4 text-sm text-(--text-3)">
          Coordinating work · {state.activeCount} active
        </p>
      )}
      <span className="sr-only" role="status">
        {unread && hasUpdate ? `Update ${state.revision}, ${state.decisions.length} decisions` : ""}
      </span>
      {latest && props.draftRevision !== undefined && props.draftRevision !== state.revision && (
        <p role="status" className="mb-2 text-sm text-(--text-2)">
          Updated while you were typing. Numbered replies refer to revision {props.draftRevision}.
        </p>
      )}
      {hasUpdate &&
        (compact ? (
          <button
            type="button"
            aria-expanded={false}
            className="cursor-pointer text-sm text-(--text-2) hover:underline"
            onClick={() => setRevealed(state.revision)}
          >
            Update ready · {timestamp(snapshot.updatedAt)}
          </button>
        ) : (
          <article aria-label="Work summary" ref={content}>
            <Revision
              snapshot={snapshot}
              current={state}
              projectName={props.projectName}
              openDecision={props.openDecision}
            />
            <div className="mt-2 flex gap-3 text-xs text-(--text-3)">
              <span>Updated {timestamp(snapshot.updatedAt)}</span>
              {latest && state.history.length > 0 && (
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
            {latest &&
              revisions.map((snapshot) => (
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
