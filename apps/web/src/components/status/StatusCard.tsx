import { useEffect, useState, useMemo, useRef } from "react";
import type { ProjectStatus, ProjectStatusUpdate } from "@cp/contracts";
import { cardLines, selectedAnswers, type CardLine, type Choices } from "./statusCard.logic";
import "./statusCard.css";

export interface CardActions {
  updating: readonly string[];
  history?: (
    id: string,
    before?: number,
  ) => Promise<{ updates: readonly ProjectStatusUpdate[]; before?: number }>;
  move?: (row: ProjectStatus, nextDeploy: boolean) => Promise<void>;
  answer: (row: ProjectStatus, answers: ReturnType<typeof selectedAnswers>) => Promise<void>;
}
const bucket = (next: boolean) => (next ? "Next deploy" : "Everything else");
function Mark({ line }: { line: CardLine }) {
  const { state, progress } = line;
  const ring = state === "working" || state === "queued";
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      role="img"
      aria-label={
        {
          working: "On track",
          queued: "Queued",
          question: "Needs you",
          stuck: "Hit a problem",
          done: "Done",
        }[state]
      }
    >
      {ring ? (
        <g
          fill="none"
          stroke={state === "queued" ? "var(--text-faint)" : "var(--sc-progress, #3b82f6)"}
          strokeWidth="2.2"
        >
          <circle cx="9" cy="9" r="7.4" strokeOpacity={state === "queued" ? 0.5 : 0.2} />
          {progress > 0 && (
            <circle
              cx="9"
              cy="9"
              r="7.4"
              pathLength="100"
              strokeDasharray={progress * 100 + " 100"}
              strokeLinecap="round"
              transform="rotate(-90 9 9)"
            />
          )}
        </g>
      ) : (
        <>
          <circle
            cx="9"
            cy="9"
            r="8.5"
            fill={
              state === "question"
                ? "var(--sc-question, #f97316)"
                : state === "done"
                  ? "var(--sc-done, #16a34a)"
                  : "var(--sc-stuck, #dc2626)"
            }
          />
          <path
            stroke="var(--sc-symbol, white)"
            fill="none"
            strokeWidth={state === "stuck" ? 1.8 : 1.7}
            strokeLinecap="round"
            strokeLinejoin="round"
            d={
              state === "question"
                ? "M6.9 7.2Q6.9 5 9 5T11.1 6.9Q11.1 8.2 9 9.1V10.1M9 12.9v.05"
                : state === "done"
                  ? "M5.4 9.3l2.5 2.4 4.8-5.2"
                  : "M9 4.9V9.8M9 12.9V12.95"
            }
          />
        </>
      )}
    </svg>
  );
}
function Check() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m5 12 4 4 10-10" />
    </svg>
  );
}
function Chevron({ back = false }) {
  return (
    <svg
      width={back ? 15 : 12}
      height={back ? 15 : 12}
      viewBox="0 0 24 24"
      fill="none"
      stroke={back ? "currentColor" : "var(--text-faint)"}
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={back ? "m15 6-6 6 6 6" : "m9 6 6 6-6 6"} />
    </svg>
  );
}

function History({
  row,
  history,
  updating,
}: {
  row: ProjectStatus;
  history: CardActions["history"];
  updating: boolean;
}) {
  const [page, setPage] = useState<Awaited<ReturnType<NonNullable<typeof history>>>>();
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!history) return;
    let current = true;
    void history(row.id).then(
      (result) => {
        if (current) setPage(result);
      },
      () => {
        if (current) setPage(undefined);
      },
    );
    return () => {
      current = false;
    };
  }, [history, row.id]);
  const updates = page?.updates.length
    ? page.updates
    : [{ text: row.detail || row.summary, at: row.updatedAt }];
  return (
    <>
      {updating && (
        <div className="sc-bars" role="status" aria-label="Updating">
          <span />
          <span />
        </div>
      )}
      <ol className="sc-updates" aria-label="Updates">
        {updates.map(({ text, at }, i) => (
          <li key={at + text}>
            <p style={{ color: i || updating ? "var(--text-2)" : "var(--text)" }}>{text}</p>
            <time dateTime={at}>
              {
                new Date(at)
                  .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })
                  .split(" ")[0]
              }
            </time>
          </li>
        ))}
      </ol>
      {history && page?.before !== undefined && (
        <button
          type="button"
          className="sc-more"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            void history(row.id, page.before)
              .then(
                (next) =>
                  setPage((old) =>
                    old === page ? { ...next, updates: [...page.updates, ...next.updates] } : old,
                  ),
                () => {},
              )
              .finally(() => setLoading(false));
          }}
        >
          See more
        </button>
      )}
    </>
  );
}
function Move({ row, move }: { row: ProjectStatus; move: NonNullable<CardActions["move"]> }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  return (
    <div
      ref={ref}
      className="sc-move"
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        Move deploy
      </button>
      {open && (
        <div role="menu" aria-label="Move deploy">
          {[true, false].map((next) => (
            <button
              type="button"
              key={bucket(next)}
              role="menuitemradio"
              aria-checked={!!row.nextDeploy === next}
              onClick={() => {
                setOpen(false);
                if (!!row.nextDeploy !== next) void move(row, next).catch(() => {});
              }}
            >
              {bucket(next)}
              {!!row.nextDeploy === next && <Check />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
function Detail({
  line,
  actions,
  drafts,
}: {
  line: CardLine;
  actions: CardActions;
  drafts: Map<string, Choices>;
}) {
  const { row, questions } = line;
  const actionUrl = line.yourMove && row.url && /^https?:\/\//i.test(row.url) ? row.url : undefined;
  const [choices, renderChoices] = useState<Choices>(() => drafts.get(row.id) ?? {});
  function setChoices(next: Choices) {
    if (Object.keys(next).length) drafts.set(row.id, next);
    else drafts.delete(row.id);
    renderChoices(next);
  }
  const [sending, setSending] = useState(false);
  const answers = selectedAnswers(questions, choices);
  const multiple = questions.length > 1;
  const updating = actions.updating.includes(row.id);
  function submit(batch: typeof answers) {
    if (sending || !batch.length) return;
    setSending(true);
    void actions
      .answer(row, batch)
      .then(
        () => {
          const remaining = Object.fromEntries(
            Object.entries(drafts.get(row.id) ?? {}).filter(
              ([key]) => !batch.some((a) => a.openedAt === key),
            ),
          );
          setChoices(remaining);
        },
        () => {},
      )
      .finally(() => setSending(false));
  }
  return (
    <>
      <div className="sc-scroll sc-detail" data-multiple={multiple}>
        <h2>
          <Mark line={line} />
          <span className={updating ? "sc-live" : ""}>{row.title}</span>
        </h2>
        {line.yourMove && (row.action || actionUrl) && (
          <p className="sc-action">
            {actionUrl ? (
              <a href={actionUrl} target="_blank" rel="noopener noreferrer">
                {row.action ?? actionUrl}
              </a>
            ) : (
              row.action
            )}
          </p>
        )}
        {!questions.length ? (
          <History key={row.updatedAt} row={row} history={actions.history} updating={updating} />
        ) : (
          <ol className="sc-decisions" aria-label="Decisions">
            {questions.map((q) => {
              const choice = choices[q.openedAt];
              const select = (custom: boolean, text: string) => {
                const next = { ...choices, [q.openedAt]: { custom, text } };
                setChoices(next);
                if (!multiple && !custom) submit(selectedAnswers(questions, next));
              };
              return (
                <li key={q.openedAt}>
                  <p>{q.question}</p>
                  {!multiple && row.detail && <p className="sc-context">{row.detail}</p>}
                  <p>
                    {q.recommendation}
                    {q.why && " " + q.why}
                  </p>
                  <div className="sc-options">
                    {[false, true].map((custom) => {
                      const selected = choice?.custom === custom;
                      return (
                        <button
                          key={String(custom)}
                          type="button"
                          aria-pressed={selected}
                          disabled={sending}
                          onClick={() => {
                            if (multiple && selected)
                              setChoices(
                                Object.fromEntries(
                                  Object.entries(choices).filter(([key]) => key !== q.openedAt),
                                ),
                              );
                            else select(custom, choice?.text ?? "");
                          }}
                        >
                          {multiple && selected && <Check />}
                          {custom ? "Something else" : (q.answer ?? q.recommendation)}
                        </button>
                      );
                    })}
                  </div>
                  {choice?.custom && (
                    <input
                      aria-label="Your answer"
                      autoFocus
                      disabled={sending}
                      value={choice.text}
                      onChange={(e) => select(true, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (!multiple) submit(answers);
                        }
                      }}
                    />
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {(multiple || (questions.length === 1 && choices[questions[0]!.openedAt]?.custom)) && (
        <footer>
          {multiple && (
            <span>
              {answers.length} of {questions.length}
            </span>
          )}
          <button
            type="button"
            disabled={sending || !answers.length}
            onClick={() => submit(answers)}
          >
            Submit
          </button>
        </footer>
      )}
    </>
  );
}
export function useStatusCard(rows: readonly ProjectStatus[], actions: CardActions, scope: string) {
  const lines = useMemo(() => cardLines(rows), [rows]);
  // Keep custom answers while moving between lines without rerendering the thread on each key.
  const drafts = useMemo(() => ({ scope, byLine: new Map<string, Choices>() }), [scope]);
  const [page, setPage] = useState<{ scope: string; next: boolean; id?: string }>();
  const visible = !!lines.length && page?.scope === scope;
  const line = visible ? lines.find((l) => l.row.id === page?.id) : undefined;
  const next = line ? !!line.row.nextDeploy : !!page?.next;
  const hide = () => setPage(undefined);
  const available = !!lines.length;
  const hasNext = lines.some((l) => l.row.nextDeploy);
  const pending = lines.some((l) => l.questions.length);
  if (page && (!available || page.scope !== scope)) setPage(undefined);
  useEffect(() => {
    if (!available) return;
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        if (!e.repeat)
          setPage((old) => (old?.scope === scope ? undefined : { scope, next: hasNext }));
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [scope, available, hasNext]);
  const button = available ? (
    <button
      type="button"
      className="sc-toggle"
      aria-label="Status"
      aria-expanded={visible}
      onClick={() => (visible ? hide() : setPage({ scope, next: hasNext }))}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.73"
        strokeLinecap="round"
      >
        <path d="M4.8 9.8q.5-2 2.7-2h9q2.2 0 2.7 2M6.3 5.6q.5-2 2.7-2h6q2.2 0 2.7 2" />
        <rect
          x="3.5"
          y="12"
          width="17"
          height="8.5"
          rx="3.5"
          {...(pending
            ? { stroke: "var(--sc-question, #f97316)", fill: "var(--sc-question, #f97316)" }
            : {})}
        />
      </svg>
    </button>
  ) : null;
  const card = visible ? (
    <section className="sc-card" aria-label="Status">
      <header>
        {line ? (
          <button type="button" className="sc-back" onClick={() => setPage({ scope, next })}>
            <Chevron back />
            {bucket(next)}
          </button>
        ) : (
          [true, false].map((b) => (
            <button
              type="button"
              key={bucket(b)}
              aria-pressed={next === b}
              onClick={() => setPage({ scope, next: b })}
            >
              {bucket(b)}
            </button>
          ))
        )}
        <span style={{ flex: 1 }} />
        {line && actions.move && <Move row={line.row} move={actions.move} />}
        <button type="button" aria-label="Hide Status" onClick={hide}>
          Hide
        </button>
      </header>
      {line ? (
        <Detail
          key={drafts.scope + ":" + line.row.id}
          line={line}
          actions={actions}
          drafts={drafts.byLine}
        />
      ) : (
        <ul className="sc-scroll" key={bucket(next)}>
          {lines
            .filter((l) => !!l.row.nextDeploy === next)
            .map((l) => (
              <li key={l.row.id}>
                <button type="button" onClick={() => setPage({ scope, next, id: l.row.id })}>
                  <Mark line={l} />
                  <span className={actions.updating.includes(l.row.id) ? "sc-live" : ""}>
                    {l.row.title}
                  </span>
                  <Chevron />
                </button>
              </li>
            ))}
        </ul>
      )}
    </section>
  ) : null;
  return { card, button, hide, line: line?.row };
}
