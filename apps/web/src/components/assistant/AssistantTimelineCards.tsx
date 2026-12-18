import type { AssistantAskCard, AssistantPing } from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { projectSourceLabel } from "@t3tools/contracts";
import { ArrowRightIcon, BellIcon, ChevronRightIcon, CornerDownLeftIcon } from "~/icons";
import { createContext, use, useState } from "react";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import type { WorkLogEntry } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";

// Fork-owned. The Assistant's own timeline rows: one card per "ask every
// coordinator" with the answers folded in, and one per ping. The timeline
// reaches them through context so its row components stay unchanged.

export interface AssistantTimelineCardsValue {
  readonly asksByActivityId: ReadonlyMap<string, AssistantAskCard>;
  readonly pingsByActivityId: ReadonlyMap<string, AssistantPing>;
  readonly projectsById: ReadonlyMap<string, EnvironmentProject>;
  readonly onOpenCoordinator: (projectId: string) => void;
  readonly onPingReply: (reply: string) => void;
}

export const AssistantTimelineCardsContext = createContext<AssistantTimelineCardsValue | null>(
  null,
);

export function AssistantTimelineCard({ workEntry }: { workEntry: WorkLogEntry }) {
  const value = use(AssistantTimelineCardsContext);
  if (value === null) return null;
  if (workEntry.assistantCard === "ask") {
    const card = value.asksByActivityId.get(workEntry.id);
    return card ? <AskCard key={card.askId} card={card} value={value} /> : null;
  }
  const ping = value.pingsByActivityId.get(workEntry.id);
  return ping ? <PingCard ping={ping} onReply={value.onPingReply} /> : null;
}

function AskCard({ card, value }: { card: AssistantAskCard; value: AssistantTimelineCardsValue }) {
  const [expanded, setExpanded] = useState(false);
  const count = card.targets.length;
  const onlyTarget = count === 1 ? card.targets[0] : undefined;
  const onlyTargetLabel = onlyTarget
    ? projectSourceLabel(value.projectsById.get(onlyTarget.projectId) ?? onlyTarget)
    : null;
  return (
    <section
      aria-label="Asked across your work"
      className="my-1 overflow-hidden rounded-xl border border-border bg-card"
      data-testid="assistant-ask-card"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
        className="block w-full cursor-pointer rounded-xl px-3.5 py-2.5 text-left hover:bg-(--hover) focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            Asked {onlyTargetLabel ?? `${count} coordinators`}
          </span>
          <span
            ref={card.answeredCount < count ? observeVisibleAnimation : undefined}
            className={cn("shrink-0 tabular-nums", card.answeredCount < count && "live-tool-shine")}
          >
            {card.answeredCount === 0 && count > 0 ? "Waiting" : `${card.answeredCount} answered`}
          </span>
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 shrink-0", expanded && "rotate-90")}
          />
        </span>
        {!expanded && <span className="mt-1 block truncate text-sm">{card.title}</span>}
      </button>
      {expanded && (
        <div className="px-3.5 pb-3">
          <ChatMarkdown text={card.question || card.title} cwd={undefined} parseRawHtml={false} />
          <ul>
            {card.targets.map((target) => {
              const project = value.projectsById.get(target.projectId);
              const label = projectSourceLabel(project ?? target);
              return (
                <li key={target.projectId} className="mt-2">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    {project && <ProjectFavicon project={project} className="size-3.5 shrink-0" />}
                    <button
                      type="button"
                      aria-label={`Open ${label}`}
                      className="min-w-0 cursor-pointer truncate text-left font-medium text-muted-foreground hover:text-foreground hover:underline"
                      onClick={() => value.onOpenCoordinator(target.projectId)}
                    >
                      {label}
                    </button>
                    {target.answer === null && !onlyTarget && (
                      <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                        Waiting
                      </span>
                    )}
                  </div>
                  {target.answer && (
                    <div className="mt-2 flex gap-2">
                      <CornerDownLeftIcon
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                      <ChatMarkdown
                        text={target.answer.text}
                        cwd={undefined}
                        parseRawHtml={false}
                        className="text-[0.84375rem] leading-5 text-secondary-label"
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

function PingCard({ ping, onReply }: { ping: AssistantPing; onReply: (reply: string) => void }) {
  const [done, setDone] = useState<string | null>(null);
  return (
    <section
      aria-label="Assistant ping"
      className="my-1 flex gap-2.5 rounded-(--r-panel) border border-border bg-(--surface-2) p-3"
      data-testid="assistant-ping-card"
    >
      <BellIcon className="mt-0.5 size-4 shrink-0 text-attention-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{ping.title}</p>
        {ping.body ? <p className="mt-0.5 text-sm text-muted-foreground">{ping.body}</p> : null}
        {ping.actions.length > 0 ? (
          <div
            className={cn(
              "mt-2.5 flex flex-wrap items-center gap-1.5",
              done !== null && "opacity-70",
            )}
          >
            {ping.actions.map((action, index) => (
              <Button
                key={action.label}
                size="compact"
                className="px-3"
                variant={index === 0 ? "default" : "outline"}
                disabled={done !== null}
                onClick={() => {
                  setDone(action.label);
                  onReply(action.reply);
                }}
              >
                {done === action.label ? "Sent" : action.label}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}
