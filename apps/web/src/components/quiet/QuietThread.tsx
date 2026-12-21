import {
  isCoordinatorPulse,
  progressBullets,
  type PulseSelection,
  visibleProgress,
} from "@cp/client-runtime/state/coordinatorPulse";
import { decisionValue, type QuietSnapshot } from "./quietUpdates";
import type { QuietDecision, QuietRevision, QuietThreadState } from "@cp/contracts";
import { ChevronRightIcon } from "~/icons";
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
  foldReceipts?: boolean;
  state: QuietThreadState;
  reply?: ((draft: PulseSelection) => void) | undefined;
  latestSnapshot?: QuietRevision | undefined;
  conversation: boolean;
  reading?: (open: boolean) => void;
  ownerAction?: (item: QuietRevision["items"][number]) => (() => void) | undefined;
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
      "needs-input",
    ].includes(item.kind) || item.id.startsWith("handoff:")
  );
}

// Coordinator agent progress is the update itself. Never fold it behind
// "Update ready".
const agentProgress = (item: QuietRevision["items"][number]) => item.id.startsWith("agent:");

function Revision({
  snapshot,
  reply,
  projectName,
  openDecision,
  current,
  ownerAction,
}: {
  snapshot: QuietSnapshot;
  reply?: QuietProps["reply"];
  projectName: QuietProps["projectName"];
  openDecision?: QuietProps["openDecision"];
  current?: QuietThreadState;
  ownerAction?: QuietProps["ownerAction"];
}) {
  const [showAll, setShowAll] = useState(false);
  const count = snapshot.decisions.length;
  const visible = snapshot.items.filter(visibleProgress);
  const total = count + visible.length;
  const limit = showAll ? total : 3;
  const items = visible.filter(
    (item, index) => index < limit - count || urgent(item) || isCoordinatorPulse(item),
  );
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
      {items.map((item) => {
        if (isCoordinatorPulse(item)) {
          const bullets = progressBullets(item.text);
          return (
            <ul
              key={item.id}
              className="mt-3 list-disc space-y-1 ps-5 first:mt-0 marker:text-(--text-3)"
            >
              {bullets.map((line, index) => (
                <li key={line}>
                  {line}
                  {reply && index === bullets.length - 1 && (
                    <button
                      type="button"
                      aria-label={`Reply to update ${snapshot.revision}`}
                      className="ms-2 cursor-pointer text-xs text-(--text-2) hover:underline focus-visible:underline"
                      onClick={() => reply({ item, revision: snapshot.revision })}
                    >
                      Reply
                    </button>
                  )}
                </li>
              ))}
            </ul>
          );
        }
        const open = ownerAction?.(item);
        return (
          <p key={item.id} className="mt-3 first:mt-0">
            {(item.kind === "hold" || item.kind === "release-hold") && (
              <span className="text-(--text-3)">
                {current && (snapshot === current || snapshot.currentHoldIds?.has(item.id))
                  ? "On hold"
                  : "Previous hold"}{" "}
                ·{" "}
              </span>
            )}
            {projectName &&
              item.text !== "On hold" &&
              !item.text.startsWith((item.projectTitle ?? projectName(item.projectId)) + ":") &&
              label(item.projectId, item.projectTitle)}
            {item.text === "On hold" && projectName
              ? (item.projectTitle ?? projectName(item.projectId))
              : item.text}
            {item.waitingOn && <> · {item.waitingOn}</>}
            {open && (
              <>
                {" "}
                <button type="button" className="cursor-pointer underline" onClick={open}>
                  View thread
                </button>
              </>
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
        );
      })}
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

export function QuietThread(props: QuietProps & { snapshot?: QuietSnapshot }) {
  const { state, conversation, onRead } = props;
  const snapshot = props.snapshot ?? state;
  const latest = !props.latestSnapshot || snapshot === props.latestSnapshot;
  const [revealed, setRevealed] = useState<number | null>(null);
  const [history, setHistory] = useState(false);
  const { reading } = props;
  useEffect(() => {
    if (!history) return;
    reading?.(true);
    return () => reading?.(false);
  }, [history, reading]);
  const content = useRef<HTMLElement>(null);
  const hasUpdate = state.decisions.length + state.items.length + state.history.length > 0;
  const unread = latest && state.revision > state.readRevision;
  const compact =
    conversation &&
    snapshot.revision === state.revision &&
    unread &&
    revealed !== state.revision &&
    !snapshot.decisions.length &&
    !snapshot.items.some((item) => urgent(item) || agentProgress(item));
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
    () =>
      history
        ? state.history
            .filter((r) => r.revision !== state.revision && (r.items.length || r.decisions.length))
            .toReversed()
        : [],
    [history, state.history, state.revision],
  );
  return (
    <div className="mx-auto w-full max-w-(--msg-width) py-3 text-[15px] leading-6 wrap-anywhere text-(--text)">
      <span className="sr-only" role="status">
        {unread && hasUpdate ? `Update ${state.revision}, ${state.decisions.length} decisions` : ""}
      </span>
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
              reply={props.reply}
              current={state}
              ownerAction={props.ownerAction}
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
                <details className="group/revision mt-2 text-sm" key={snapshot.revision}>
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3 shrink-0 text-icon-muted opacity-70 group-open/revision:rotate-90"
                    />
                    Revision {snapshot.revision} · {timestamp(snapshot.updatedAt)}
                  </summary>
                  <Revision
                    reply={props.reply}
                    snapshot={snapshot}
                    projectName={props.projectName}
                  />
                </details>
              ))}
          </article>
        ))}
    </div>
  );
}
