import type { TaskHome, TaskRecurrence } from "@t3tools/contracts";
import {
  formatTaskHome,
  formatTaskRecurrence,
  formatTaskRecurrenceCadence,
  isHomeAtTarget,
  taskRecurrenceEnd,
  withTaskRecurrenceCadence,
  withTaskRecurrenceEnd,
  type TaskMoveTarget,
} from "@t3tools/client-runtime/state/projects";
import { TASK_RECURRENCE_COUNT_MAX } from "@t3tools/contracts";
import { addTaskDays, localTaskDate, taskWeekday } from "@t3tools/contracts";
import { CalendarIcon, CheckIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Calendar } from "../ui/calendar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Menu,
  MenuGroup,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type MoveEntry = {
  readonly label: string;
  readonly hint?: string;
  /** The single key that picks this entry while the menu is open. */
  readonly key?: string;
  readonly target: TaskMoveTarget;
};

/** The Move menu: a day, a commitment, or a backlog. One home per task. */
export function moveEntries(today: string): readonly [MoveEntry[], MoveEntry[], MoveEntry[]] {
  const tomorrow = addTaskDays(today, 1);
  return [
    [
      {
        label: "Today",
        key: "t",
        hint: WEEKDAYS_SHORT[taskWeekday(today)]!,
        target: { kind: "today" },
      },
      {
        label: "Tomorrow",
        hint: WEEKDAYS_SHORT[taskWeekday(tomorrow)]!,
        target: { kind: "tomorrow" },
      },
    ],
    [
      { label: "This week", key: "w", target: { kind: "commit", horizon: "week" } },
      { label: "This month", key: "m", target: { kind: "commit", horizon: "month" } },
      { label: "This year", key: "y", target: { kind: "commit", horizon: "year" } },
    ],
    [
      { label: "Week backlog", target: { kind: "backlog", horizon: "week" } },
      { label: "Month backlog", target: { kind: "backlog", horizon: "month" } },
      { label: "Year backlog", target: { kind: "backlog", horizon: "year" } },
      {
        label: "General backlog",
        key: "b",
        target: { kind: "backlog", horizon: null },
      },
    ],
  ];
}

/** The entry a single key press picks in the open Move menu, if any. */
export function moveEntryForKey(today: string, key: string): MoveEntry | undefined {
  const pressed = key.toLowerCase();
  return moveEntries(today)
    .flat()
    .find((entry) => entry.key === pressed);
}

const moveItemClass =
  "h-8 gap-2.5 rounded-[7px] px-2.5 text-[0.84375rem] sm:text-[0.84375rem] data-highlighted:bg-(--hover)";
const movePopupClass =
  "max-w-(--available-width) rounded-[14px] border-0 bg-(--surface) shadow-(--shadow-pop) dark:shadow-(--shadow-pop) [&>div]:p-1.5";

export function TaskMoveMenu(props: {
  readonly home: TaskHome;
  readonly today: string;
  readonly onMove: (target: TaskMoveTarget) => void;
  readonly onPickDate: (date: string) => void;
  readonly children: ReactNode;
  readonly className?: string;
  readonly openRequest?: number;
}) {
  const [days, periods, backlogs] = moveEntries(props.today);
  const today = new Date(`${props.today}T12:00:00`);
  const selectedDay =
    props.home.kind === "date" ? new Date(`${props.home.date}T12:00:00`) : undefined;
  const [open, setOpen] = useState(false);
  const dateInput = useRef<HTMLInputElement>(null);
  const [handledRequest, setHandledRequest] = useState(props.openRequest ?? 0);
  if (props.openRequest && props.openRequest !== handledRequest) {
    setHandledRequest(props.openRequest);
    setOpen(true);
  }
  const pickDate = (date: string) => {
    setOpen(false);
    props.onPickDate(date);
  };
  const moveItem = (entry: MoveEntry) => (
    <MenuItem
      key={entry.label}
      className={cn(moveItemClass, "group/move-item")}
      onClick={() => props.onMove(entry.target)}
      aria-keyshortcuts={entry.key}
    >
      <span className="flex-1">{entry.label}</span>
      {entry.key && (
        <kbd
          aria-hidden
          className="invisible text-xs text-(--text-3) uppercase group-data-highlighted/move-item:visible"
        >
          {entry.key}
        </kbd>
      )}
      {entry.hint && <span className="text-[0.78125rem] text-(--text-3)">{entry.hint}</span>}
      {isHomeAtTarget(props.home, entry.target, props.today) && (
        <CheckIcon aria-label="Current" className="size-3.5 text-foreground" />
      )}
    </MenuItem>
  );
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        className={props.className}
        aria-label={`Move task, now ${formatTaskHome(props.home, props.today)}`}
      >
        {props.children}
      </MenuTrigger>
      <MenuPopup
        align="start"
        aria-label="Move task"
        className={cn(movePopupClass, "w-[290px]")}
        onKeyDownCapture={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          // Letters still pick an entry while the date field has focus; digits fill it.
          if (event.target instanceof HTMLInputElement && event.target.type !== "date") return;
          if (event.key.toLowerCase() === "d") {
            event.preventDefault();
            event.stopPropagation();
            dateInput.current?.focus();
            dateInput.current?.showPicker?.();
            return;
          }
          const entry = moveEntryForKey(props.today, event.key);
          if (entry === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          props.onMove(entry.target);
        }}
      >
        <MenuGroup>
          {days.map(moveItem)}
          {periods.map(moveItem)}
        </MenuGroup>
        <MenuSeparator className="mx-1.5" />
        <MenuSub>
          <MenuSubTrigger className={moveItemClass}>Backlog</MenuSubTrigger>
          <MenuSubPopup className={cn(movePopupClass, "w-44")}>
            {backlogs.map(moveItem)}
          </MenuSubPopup>
        </MenuSub>
        <MenuSeparator className="mx-1.5" />
        <div
          className="relative px-1.5 pt-1 pb-1"
          onKeyDown={(event) => {
            // The calendar grid owns its arrow keys and button activation.
            if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
          }}
        >
          <Calendar
            mode="single"
            required
            today={today}
            defaultMonth={selectedDay ?? today}
            selected={selectedDay}
            onSelect={(date) => pickDate(localTaskDate(date.getTime()))}
            showOutsideDays={false}
            formatters={{ formatWeekdayName: (date) => WEEKDAYS_SHORT[date.getDay()]!.slice(0, 1) }}
            className="w-full [--cell-size:30px] sm:[--cell-size:30px] [&_table]:w-full [&_table]:table-fixed"
            classNames={{
              month_caption: "mx-0 me-20 h-6 justify-start px-1",
              caption_label: "text-[0.8125rem] font-semibold sm:text-[0.8125rem]",
              nav: "end-0 w-fit",
              button_next: "size-6 text-(--text-3)",
              button_previous: "size-6 text-(--text-3)",
              weekday: "h-5 text-[0.6875rem] font-normal text-(--text-3)",
              day_button:
                "h-[30px] w-full rounded-full text-[0.78125rem] tabular-nums text-(--text-3) sm:text-[0.78125rem] in-data-selected:bg-transparent in-data-selected:font-semibold in-data-selected:text-foreground in-data-selected:inset-ring-[1.5px] in-data-selected:inset-ring-foreground",
              today: "relative",
            }}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <label className="absolute end-[58px] top-1 flex size-6 items-center justify-center rounded-lg text-(--text-3) hover:bg-(--hover) focus-within:ring-2 focus-within:ring-ring">
                  <CalendarIcon aria-hidden className="size-3.5" />
                  <input
                    ref={dateInput}
                    type="date"
                    aria-label="Pick a date"
                    aria-keyshortcuts="D"
                    className="absolute inset-0 size-full cursor-pointer opacity-0 [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:size-full"
                    value={props.home.kind === "date" ? props.home.date : ""}
                    onChange={(event) => {
                      if (event.target.value) pickDate(event.target.value);
                    }}
                  />
                </label>
              }
            />
            <TooltipPopup>Pick a date (D)</TooltipPopup>
          </Tooltip>
        </div>
      </MenuPopup>
    </Menu>
  );
}

const REPEAT_OPTIONS: ReadonlyArray<{
  readonly label: string;
  readonly value: TaskRecurrence | null;
}> = [
  { label: "Does not repeat", value: null },
  { label: "Daily", value: { frequency: "daily", interval: 1 } },
  { label: "Weekly", value: { frequency: "weekly", interval: 1 } },
  { label: "Every 2 weeks", value: { frequency: "weekly", interval: 2 } },
  { label: "Monthly", value: { frequency: "monthly", interval: 1 } },
];

export function TaskRepeatMenu(props: {
  readonly recurrence: TaskRecurrence | undefined;
  readonly disabled?: boolean;
  readonly onChange: (value: TaskRecurrence | null) => void;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const { recurrence } = props;
  const current = recurrence === undefined ? null : formatTaskRecurrenceCadence(recurrence);
  const end = recurrence === undefined ? null : taskRecurrenceEnd(recurrence);
  const mark = (on: boolean) => (
    <CheckIcon aria-hidden className={cn("size-3.5 shrink-0", on ? "opacity-100" : "opacity-0")} />
  );
  return (
    <Menu>
      <MenuTrigger
        className={props.className}
        disabled={props.disabled}
        aria-label={
          recurrence === undefined ? "Repeat" : `Repeats ${formatTaskRecurrence(recurrence)}`
        }
      >
        {props.children}
      </MenuTrigger>
      <MenuPopup align="start" className="w-52">
        {REPEAT_OPTIONS.map((option) => {
          const label = option.value === null ? null : formatTaskRecurrenceCadence(option.value);
          return (
            <MenuItem
              key={option.label}
              onClick={() => props.onChange(withTaskRecurrenceCadence(recurrence, option.value))}
            >
              <span className="flex w-full items-center gap-2">
                {mark(label === current)}
                {option.label}
              </span>
            </MenuItem>
          );
        })}
        {recurrence !== undefined && end !== null ? (
          <MenuGroup>
            <MenuSeparator />
            <div className="px-2 py-1 text-muted-foreground text-xs">Ends</div>
            <MenuItem
              onClick={() => props.onChange(withTaskRecurrenceEnd(recurrence, { kind: "never" }))}
            >
              <span className="flex w-full items-center gap-2">
                {mark(end.kind === "never")}
                Never
              </span>
            </MenuItem>
            <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-sm hover:bg-accent">
              {mark(end.kind === "count")}
              <span className="flex-1">After</span>
              <input
                type="number"
                min={1}
                max={TASK_RECURRENCE_COUNT_MAX}
                aria-label="Number of times"
                className="w-12 rounded border bg-transparent px-1 text-right"
                defaultValue={end.kind === "count" ? end.count : ""}
                onKeyDown={(event) => event.stopPropagation()}
                onChange={(event) => {
                  const count = Number(event.target.value);
                  if (Number.isInteger(count) && count >= 1 && count <= TASK_RECURRENCE_COUNT_MAX) {
                    props.onChange(withTaskRecurrenceEnd(recurrence, { kind: "count", count }));
                  }
                }}
              />
              <span>times</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-sm hover:bg-accent">
              {mark(end.kind === "date")}
              <span className="flex-1">On</span>
              <input
                type="date"
                aria-label="End date"
                className="cursor-pointer bg-transparent"
                value={end.kind === "date" ? end.date : ""}
                onChange={(event) => {
                  if (event.target.value) {
                    props.onChange(
                      withTaskRecurrenceEnd(recurrence, { kind: "date", date: event.target.value }),
                    );
                  }
                }}
              />
            </label>
          </MenuGroup>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

const REMINDER_TIMES = ["08:00", "09:00", "12:00", "15:00", "17:00", "20:00"];

export function TaskReminderMenu(props: {
  readonly time: string | undefined;
  readonly onChange: (time: string | null) => void;
  readonly children: ReactNode;
  readonly className?: string;
  readonly formatTime: (time: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(props.time ?? "");
  const cancelled = useRef(false);
  const committed = useRef(props.time ?? "");
  const commitDraft = () => {
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    if (draft && draft !== committed.current) {
      committed.current = draft;
      props.onChange(draft);
    }
  };
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDraft(props.time ?? "");
          committed.current = props.time ?? "";
          cancelled.current = false;
        }
        setOpen(next);
      }}
    >
      <MenuTrigger className={props.className} aria-label="Remind">
        {props.children}
      </MenuTrigger>
      <MenuPopup align="start" className="w-40">
        {REMINDER_TIMES.map((time) => (
          <MenuItem key={time} onClick={() => props.onChange(time)}>
            <span className="flex w-full items-center gap-2">
              <CheckIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0",
                  props.time === time ? "opacity-100" : "opacity-0",
                )}
              />
              {props.formatTime(time)}
            </span>
          </MenuItem>
        ))}
        <label className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-sm hover:bg-accent">
          <span aria-hidden className="size-3.5 shrink-0" />
          <span className="flex-1">Other</span>
          <input
            type="time"
            aria-label="Reminder time"
            className="w-5 cursor-pointer opacity-60"
            value={draft}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape") {
                  cancelled.current = true;
                  setDraft(props.time ?? "");
                } else commitDraft();
                setOpen(false);
              }
            }}
            onBlur={commitDraft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        {props.time !== undefined ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => props.onChange(null)}>No reminder</MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
