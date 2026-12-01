import { AssistantMark } from "./AssistantMark";
import { ProjectMark } from "../ProjectMark";

import { Button } from "../ui/button";

// Fork-owned. What an Assistant channel shows before it has any messages. On
// Today it keeps the brief's place: a greeting, the brief's status and the
// live counts the brief would lead with, so the page never opens on a blank
// chat.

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
    readonly onOpen: () => void;
  }>;
  readonly questions: number;
  readonly onOpenQuestions: () => void;
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly tasksTodayCount: number | null;
  readonly now: Date;
  readonly onOpenSettings: () => void;
  readonly onOpenTasks: () => void;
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
  return (
    <div
      className="h-full min-h-0 overflow-y-auto bg-(--surface)"
      data-testid="assistant-today-empty"
    >
      <div className="mx-auto flex w-full max-w-(--msg-width) flex-col gap-4 px-7 py-6 text-(length:--fs-msg) leading-(--lh-msg) text-(--text)">
        <p>
          {greetingFor(props.now)}.{" "}
          {hasItems
            ? "Here’s what needs you today."
            : props.loading
              ? "Checking your Projects…"
              : props.incomplete
                ? "Some Project updates are unavailable."
                : "Nothing needs you across your Projects right now."}
        </p>
        {hasItems ? (
          <ul className="flex flex-col gap-3">
            {props.items.map((item) => (
              <li key={item.key} className="flex items-start gap-2.5">
                <ProjectMark
                  projectName={item.projectTitle}
                  projectId={item.projectId}
                  mark={item.mark}
                />
                <span className="min-w-0 break-words">
                  <button
                    type="button"
                    className="cursor-pointer text-start font-semibold hover:underline"
                    onClick={item.onOpen}
                  >
                    {item.title}
                  </button>
                  {": "}
                  {item.summary}
                </span>
              </li>
            ))}
            {props.questions > 0 ? (
              <li className="flex items-start gap-2.5">
                <AssistantMark />
                <span>
                  <button
                    type="button"
                    className="cursor-pointer font-semibold hover:underline"
                    onClick={props.onOpenQuestions}
                  >
                    {props.questions === 1 ? "One question" : `${props.questions} questions`}
                  </button>{" "}
                  {props.questions === 1 ? "is" : "are"} waiting on you.
                </span>
              </li>
            ) : null}
          </ul>
        ) : null}
        <div className="flex flex-col items-start gap-2 text-(length:--fs-secondary) leading-(--lh-secondary) text-(--text-3)">
          {props.tasksTodayCount !== null ? (
            <button
              type="button"
              className="cursor-pointer hover:text-foreground hover:underline"
              onClick={props.onOpenTasks}
            >
              {props.tasksTodayCount === 0
                ? "No tasks today"
                : `${props.tasksTodayCount} ${props.tasksTodayCount === 1 ? "task" : "tasks"} today`}{" "}
              · Open Tasks
            </button>
          ) : null}
          {props.briefTime === null ? (
            <Button size="xs" variant="outline" onClick={props.onOpenSettings}>
              Turn on morning brief
            </Button>
          ) : (
            <p>
              Next brief at {formatBriefTime(props.briefTime)}
              {props.briefDays === "weekdays" ? " on weekdays" : ""}.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
