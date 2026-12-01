import type { AssistantAskCard, AssistantPing } from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { projectSourceLabel } from "@t3tools/contracts";
import { ArrowRightIcon, BellIcon, CornerDownLeftIcon } from "lucide-react";
import { createContext, use, useState } from "react";

import { cn } from "~/lib/utils";
import type { WorkLogEntry } from "../../session-logic";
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
    return card ? <AskCard card={card} value={value} /> : null;
  }
  const ping = value.pingsByActivityId.get(workEntry.id);
  return ping ? <PingCard ping={ping} onReply={value.onPingReply} /> : null;
}

function AskCard({ card, value }: { card: AssistantAskCard; value: AssistantTimelineCardsValue }) {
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
      <div className="flex items-center gap-2 px-3.5 pt-3 text-xs text-muted-foreground">
        <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="flex-1">
          Asked{" "}
          {onlyTarget ? (
            <button
              type="button"
              aria-label={`Open ${onlyTargetLabel}`}
              onClick={() => value.onOpenCoordinator(onlyTarget.projectId)}
              className="cursor-pointer hover:text-foreground hover:underline"
            >
              {onlyTargetLabel}
            </button>
          ) : (
            `${count} coordinators`
          )}
        </span>
        <span className={cn("tabular-nums", card.answeredCount < count && "live-tool-shine")}>
          {card.answeredCount === 0 && count > 0 ? "Waiting" : `${card.answeredCount} answered`}
        </span>
      </div>
      <p className="px-3.5 pt-2 text-[0.90625rem] leading-[1.3125rem] whitespace-pre-wrap">
        {card.question || card.title}
      </p>
      <ul className="px-3.5 pb-3">
        {card.targets.map((target) => {
          if (onlyTarget && !target.answer) return null;
          const project = value.projectsById.get(target.projectId);
          const label = projectSourceLabel(project ?? target);
          return (
            <li key={target.projectId} className="mt-2">
              {!onlyTarget ? (
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  {project ? (
                    <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                  ) : null}
                  <button
                    type="button"
                    aria-label={`Open ${label}`}
                    className="min-w-0 cursor-pointer truncate text-left font-medium text-muted-foreground hover:text-foreground hover:underline"
                    onClick={() => value.onOpenCoordinator(target.projectId)}
                  >
                    {label}
                  </button>
                  {target.answer === null ? (
                    <span className="ms-auto shrink-0 text-xs text-muted-foreground">Waiting</span>
                  ) : null}
                </div>
              ) : null}
              {target.answer ? (
                <div className="mt-2 flex gap-2">
                  <CornerDownLeftIcon
                    className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <p className="text-[0.84375rem] leading-5 whitespace-pre-wrap text-secondary-label">
                    {target.answer.text}
                  </p>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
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
