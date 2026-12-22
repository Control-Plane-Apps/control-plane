import { ProjectStatusPanel } from "./ProjectStatusPanel";
import {
  inactiveStatusDot,
  statusReplies,
  statusCardDestination,
  targetedQuestions,
  statusAttention,
  type StatusCardTarget,
} from "@cp/client-runtime/state/projectSummary";
import { randomUUID } from "../../lib/utils";
import { useSyncExternalStore, useEffect, useState, useMemo, useRef } from "react";
import { create } from "zustand";
import {
  recommendedAnswerLabel,
  statusDisplayUpdates,
  statusDecisionContext,
  type AssistantNeedsYouReplyResult,
  type ProjectStatus,
  type ProjectStatusUpdate,
} from "@cp/contracts";
import { cardLines, selectedAnswers, type CardLine, type Choices } from "./statusCard.logic";
import { DecisionCard } from "./DecisionDeck";
import "./statusCard.css";

const replies = statusReplies(randomUUID);
export interface CardActions {
  reply?: (
    row: ProjectStatus,
    text: string,
    questionId: string,
  ) => Promise<AssistantNeedsYouReplyResult>;
  legacy?: {
    pending: (status: ProjectStatus) => boolean;
    answer: (status: ProjectStatus, second?: boolean) => void;
    other: (status: ProjectStatus) => void;
  };
  updating: readonly string[];
  history?: (
    id: string,
    before?: number,
  ) => Promise<{ updates: readonly ProjectStatusUpdate[]; before?: number }>;
  move?: (row: ProjectStatus, nextDeploy: boolean) => Promise<void>;
  answer?: (
    row: ProjectStatus,
    answers: ReturnType<typeof selectedAnswers>,
  ) => Promise<AssistantNeedsYouReplyResult>;
}
function isStatusShortcut(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key">,
) {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "g";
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
          stuck: "Action needed",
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
  const updates = statusDisplayUpdates(row, page?.updates);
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
// Keep the draft and submission lock across closing the card, moving a line and
// remounting the coordinator. A choice belongs to one openedAt version only.
type LineDraft = {
  choices: Choices;
  sending: readonly string[];
  confirmed: readonly string[];
};
const emptyDraft: LineDraft = { choices: {}, sending: [], confirmed: [] };
const useDrafts = create<Record<string, LineDraft>>(() => ({}));

function Detail({
  line,
  actions,
  draftKey,
}: {
  line: CardLine;
  actions: CardActions;
  draftKey: string;
}) {
  const { row, questions } = line;
  const reply = useSyncExternalStore(replies.subscribe, () => replies.read(draftKey));
  const sendReply = () =>
    actions.reply && replies.send(draftKey, (text, id) => actions.reply!(row, text, id));
  const actionUrl = line.yourMove && row.url && /^https?:\/\//i.test(row.url) ? row.url : undefined;
  const { choices, sending, confirmed } = useDrafts((drafts) => drafts[draftKey] ?? emptyDraft);
  const current = () => useDrafts.getState()[draftKey] ?? emptyDraft;
  function updateChoice(version: string, value?: Choices[string]) {
    const draft = current();
    if (!actions.answer || draft.sending.includes(version) || draft.confirmed.includes(version))
      return;
    const next = { ...draft.choices };
    if (value) next[version] = value;
    else delete next[version];
    useDrafts.setState({ [draftKey]: { ...draft, choices: next } });
    if (value && !multiple && !value.custom) void submit(selectedAnswers(questions, next));
  }
  const answers = selectedAnswers(questions, choices);
  const multiple = questions.length > 1;
  const updating = actions.updating.includes(row.id);
  async function submit(batch: typeof answers) {
    const draft = current();
    if (
      !actions.answer ||
      !batch.length ||
      batch.some((a) => draft.sending.includes(a.openedAt) || draft.confirmed.includes(a.openedAt))
    )
      return;
    const versions = batch.map((a) => a.openedAt);
    useDrafts.setState({ [draftKey]: { ...draft, sending: [...draft.sending, ...versions] } });
    let accepted = false;
    try {
      const result = await actions.answer(row, batch);
      accepted = typeof result?.queued === "boolean";
    } catch {
      // The command reports the failure. Keep all choices for a retry.
    } finally {
      // Other versions may have been edited or submitted while this request ran.
      const latest = current();
      const remaining = { ...latest.choices };
      if (accepted) for (const version of versions) delete remaining[version];
      useDrafts.setState({
        [draftKey]: {
          choices: remaining,
          sending: latest.sending.filter((version) => !versions.includes(version)),
          confirmed: accepted ? [...latest.confirmed, ...versions] : latest.confirmed,
        },
      });
    }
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
              const context = statusDecisionContext(multiple ? undefined : row.detail, q.why);
              const choice = choices[q.openedAt];
              const disabled =
                !actions.answer || sending.includes(q.openedAt) || confirmed.includes(q.openedAt);
              return (
                <li key={q.openedAt}>
                  <p>{q.question}</p>
                  {context && <p className="sc-context">{context}</p>}
                  <p>{q.recommendation}</p>
                  <div className="sc-options">
                    {[false, true].map((custom) => {
                      const selected = choice?.custom === custom;
                      return (
                        <button
                          key={String(custom)}
                          type="button"
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => {
                            if (multiple && selected) updateChoice(q.openedAt);
                            else updateChoice(q.openedAt, { custom, text: choice?.text ?? "" });
                          }}
                        >
                          {multiple && selected && <Check />}
                          {custom ? "Something else" : recommendedAnswerLabel(q)}
                        </button>
                      );
                    })}
                  </div>
                  {choice?.custom && (
                    <input
                      aria-label="Your answer"
                      autoFocus
                      disabled={disabled}
                      value={choice.text}
                      onChange={(e) =>
                        updateChoice(q.openedAt, { custom: true, text: e.target.value })
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (!multiple) void submit(answers);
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
      {actions.reply && (
        <div className="sc-reply">
          <textarea
            rows={1}
            aria-label="Reply to coordinator"
            placeholder="Reply to coordinator"
            value={reply.text}
            maxLength={20000}
            disabled={reply.state === "Sending"}
            onChange={(e) => replies.edit(draftKey, e.target.value)}
            onKeyDown={(e) => {
              if (isStatusShortcut(e)) return;
              e.stopPropagation();
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendReply();
              }
            }}
          />
          <span role="status">{reply.state === "Retry" ? "Unconfirmed" : reply.state}</span>
          <button
            type="button"
            disabled={!reply.text.trim() || reply.state === "Sending"}
            onClick={() => void sendReply()}
          >
            {reply.state === "Retry" ? "Retry" : "Send"}
          </button>
        </div>
      )}
      {(multiple || (questions.length === 1 && choices[questions[0]!.openedAt]?.custom)) && (
        <footer>
          {multiple && (
            <span>
              {answers.length} of {questions.length}
            </span>
          )}
          <button
            type="button"
            disabled={
              !actions.answer ||
              answers.some((a) => sending.includes(a.openedAt)) ||
              !answers.length
            }
            onClick={() => void submit(answers)}
          >
            Submit
          </button>
        </footer>
      )}
    </>
  );
}
const useCardRequest = create<{ threadKey: string; target: StatusCardTarget } | null>(() => null);
export function requestStatusCard(
  threadKey: string,
  target: StatusCardTarget = {},
  passive = false,
) {
  if (passive && useCardRequest.getState()?.threadKey === threadKey) return;
  useCardRequest.setState({ threadKey, target }, true);
}

export function useStatusCard(
  rows: readonly ProjectStatus[],
  actions: CardActions,
  scope: string,
  threadKey?: string | null,
  panel?: { open: boolean; show: () => void; close: () => void },
) {
  const lines = useMemo(() => cardLines(rows), [rows]);
  const [page, setPage] = useState<{
    scope: string;
    next: boolean;
    id?: string;
    openedAt?: string | undefined;
  }>();
  const visible = panel ? panel.open : page?.scope === scope;
  const selectedLine = visible ? lines.find((l) => l.row.id === page?.id) : undefined;
  const line = selectedLine && {
    ...selectedLine,
    questions: targetedQuestions(selectedLine.questions, page?.openedAt),
  };
  const defaultNext = lines.some((l) => l.row.nextDeploy);
  const next = line ? !!line.row.nextDeploy : (page?.next ?? defaultNext);
  const hide = () => {
    setPage(undefined);
    panel?.close();
  };
  const available = !!lines.length || !!panel;
  const attention = statusAttention(lines.map((l) => l.state));
  const waiting = lines.find((l) => l.questions.length);
  const question = waiting?.questions[0];
  const shortcut =
    waiting && question ? (
      <button
        type="button"
        className="sc-shortcut"
        onClick={() => {
          setPage({ scope, next: !!waiting.row.nextDeploy, id: waiting.row.id });
          panel?.show();
        }}
      >
        <strong>?</strong> {question.question}
      </button>
    ) : null;
  const toggle = () => {
    if (visible) hide();
    else {
      setPage({ scope, next: defaultNext });
      panel?.show();
    }
  };

  const pending = lines.some((l) => l.questions.length);
  if (page && page.scope !== scope) setPage(undefined);
  useEffect(() => {
    if (!available) return;
    const key = (e: KeyboardEvent) => {
      if (isStatusShortcut(e)) {
        e.preventDefault();
        if (!e.repeat) toggle();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const request = useCardRequest((state) => (state?.threadKey === threadKey ? state : null));
  const [handled, setHandled] = useState<typeof request>(null);
  if (request && request !== handled) {
    setHandled(request);
    setPage({
      scope,
      openedAt: request.target.openedAt,
      ...statusCardDestination(
        lines.map((l) => l.row),
        request.target,
      ),
    });
  }
  useEffect(() => {
    if (request && useCardRequest.getState() === request) {
      useCardRequest.setState(null, true);
      panel?.show();
    }
  }, [request, panel]);
  const button = available ? (
    <button
      type="button"
      className="sc-toggle"
      aria-label="Status"
      aria-expanded={visible}
      aria-description={attention?.label}
      onClick={toggle}
    >
      <svg
        width="21"
        height="21"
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
          {...(pending && attention?.symbol === "?"
            ? { stroke: "var(--sc-question, #f97316)", fill: "var(--sc-question, #f97316)" }
            : {})}
        />
      </svg>
      {attention && (
        <span aria-hidden style={{ background: attention.color }}>
          {attention.symbol}
        </span>
      )}
    </button>
  ) : null;
  if (
    (actions.legacy || (!actions.answer && !line?.row.questions)) &&
    line?.questions.length === 1 &&
    line.row.decision &&
    line.questions[0]?.openedAt === line.row.decision.openedAt
  ) {
    const legacy = actions.legacy;
    const card = (
      <div className="pb-2.5">
        <DecisionCard
          key={JSON.stringify([scope, line.row.id, line.row.decision.openedAt])}
          status={line.row}
          position={1}
          total={1}
          disabled={!legacy}
          sending={legacy?.pending(line.row) ?? false}
          onAnswer={legacy?.answer ?? (() => {})}
          onOther={(row) => {
            legacy?.other(row);
            hide();
          }}
          onClose={hide}
        />
      </div>
    );
    return { card, button, shortcut, hide, line: line.row };
  }
  const dot = inactiveStatusDot(lines, (l) => (!!l.row.nextDeploy !== next ? l.state : undefined));
  const card = visible ? (
    <ProjectStatusPanel>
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
              aria-label={next !== b && dot ? bucket(b) + ", " + dot.label : undefined}
              data-dot={next !== b ? dot?.color : undefined}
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
          key={JSON.stringify([scope, line.row.id])}
          line={line}
          actions={actions}
          draftKey={JSON.stringify([scope, line.row.id])}
        />
      ) : (
        <ul className="sc-scroll" key={bucket(next)}>
          {!lines.some((l) => !!l.row.nextDeploy === next) && (
            <li>{next ? "No work slated for the next deploy." : "No other work yet."}</li>
          )}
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
    </ProjectStatusPanel>
  ) : null;
  return { card, button, shortcut, hide, line: line?.row };
}
