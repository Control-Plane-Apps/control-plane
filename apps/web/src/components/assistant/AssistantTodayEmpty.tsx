import type { ReactNode } from "react";

import { ProjectMark } from "../ProjectMark";
import { AssistantMark } from "./AssistantMark";
import { cardAge, homeCards } from "./assistantTodayHome.logic";

// Fork-owned. What an Assistant channel shows before it has any messages. On
// Today it is the Assistant home (Desk-Assistant board): a centered greeting
// and up to three cards for what needs the user, with the morning brief in
// the Assistant's card when no questions wait. It also covers the Today
// conversation when the user opens it after being away (showsTodayHome).

export interface AssistantTodayEmptyProps {
  /** Today (the coordinator thread) or another channel. */
  readonly kind: "today" | "channel";
  readonly channelLabel: string;
  /** The brief schedule's time ("07:00") when it is on, else null. */
  readonly briefTime: string | null;
  readonly briefDays: "weekdays" | "every-day";
  readonly items: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly summary: string;
    readonly projectTitle: string;
    readonly projectId: string;
    readonly mark?: string | null | undefined;
    /** When this started needing the user (ISO). */
    readonly since: string;
    readonly onOpen: () => void;
  }>;
  readonly questions: number;
  readonly onOpenQuestions: () => void;
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly now: Date;
  readonly onOpenSettings: () => void;
}

export function greetingFor(now: Date): string {
  const hour = now.getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/** "07:00" -> "7:00 AM" in the user's locale. */
export function formatBriefTime(time: string): string {
  const [hours, minutes] = time.split(":").map((part) => Number.parseInt(part, 10));
  const date = new Date(2000, 0, 1, hours ?? 7, minutes ?? 0);
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function AssistantTodayEmpty(props: AssistantTodayEmptyProps) {
  if (props.kind === "channel") {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-5 pt-10">
        <h2 className="text-base font-semibold text-foreground">{props.channelLabel}</h2>
        <p className="text-sm text-muted-foreground">
          Nothing here yet. Ask the Assistant something and the conversation stays in this channel.
        </p>
      </div>
    );
  }
  const hasItems = props.items.length > 0 || props.questions > 0;
  const nowMs = props.now.getTime();
  const cards = homeCards(props.items, props.questions);
  return (
    <div
      className="flex h-full min-h-0 flex-1 justify-center overflow-y-auto bg-(--surface) px-8 pt-[18px]"
      data-testid="assistant-today-empty"
    >
      <div className="flex w-full max-w-[736px] flex-col gap-[30px] pt-[clamp(24px,20vh,178px)] pb-6">
        <div className="type-greeting text-center text-(--text)">
          <h1 className="m-0">{greetingFor(props.now)}</h1>
          <p className="m-0 text-(--text-3)">
            {hasItems
              ? "Here’s what needs you today"
              : props.loading
                ? "Checking your Projects…"
                : props.incomplete
                  ? "Some Project updates are unavailable"
                  : "Nothing needs you right now"}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-3">
          {cards.map((card) =>
            card.kind === "project" ? (
              <HomeCard
                key={card.item.key}
                mark={
                  <ProjectMark
                    className="size-[18px] shrink-0"
                    project={{
                      id: card.item.projectId,
                      title: card.item.projectTitle,
                      mark: card.item.mark,
                    }}
                  />
                }
                label={card.item.projectTitle}
                age={cardAge(card.item.since, nowMs)}
                title={card.item.title}
                detail={card.item.summary}
                onClick={card.item.onOpen}
              />
            ) : card.kind === "questions" ? (
              <HomeCard
                key="questions"
                mark={<AssistantMark className="size-[18px] shrink-0" />}
                label="Assistant"
                title={card.count === 1 ? "1 question" : `${card.count} questions`}
                detail="Waiting on you"
                onClick={props.onOpenQuestions}
              />
            ) : (
              <HomeCard
                key="brief"
                mark={<AssistantMark className="size-[18px] shrink-0" />}
                label="Assistant"
                title="Morning brief"
                detail={
                  props.briefTime === null
                    ? "Turn it on in Settings"
                    : `Next at ${formatBriefTime(props.briefTime)}${props.briefDays === "weekdays" ? " on weekdays" : ""}`
                }
                onClick={props.onOpenSettings}
              />
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One raised card: 128px tall, 20px corners, meta row on top, title and line
 * below. Cards share the row equally up to 360px each, so three fill the
 * column and one or two stay a readable width instead of a narrow tall tile.
 */
function HomeCard(props: {
  readonly mark: ReactNode;
  readonly label: string;
  readonly age?: string;
  readonly title: string;
  readonly detail: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="surface-card flex min-h-32 w-full cursor-pointer flex-col justify-between gap-[18px] rounded-card px-4 pt-4 pb-[15px] text-start sm:w-auto sm:max-w-[360px] sm:min-w-0 sm:flex-1"
      onClick={props.onClick}
    >
      <span className="type-meta flex min-w-0 items-center gap-2 text-(--text-3)">
        {props.mark}
        <span className="truncate">{props.label}</span>
        {props.age !== undefined ? <span className="ms-auto shrink-0">{props.age}</span> : null}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="type-tile-title line-clamp-2 break-words text-(--text)">
          {props.title}
        </span>
        <span className="type-row line-clamp-2 break-words text-(--text-2)">{props.detail}</span>
      </span>
    </button>
  );
}
