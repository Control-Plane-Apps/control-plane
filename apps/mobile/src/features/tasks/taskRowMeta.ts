import {
  formatTaskHome,
  formatTaskRecurrence,
  formatTaskShortDate,
  formatTaskTime,
} from "@t3tools/client-runtime/state/projects";
import type { Task } from "@t3tools/contracts";

/** The one detail a task row shows at its right: a date, a time, a repeat or its Project. */
export type TaskRowDetail =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "repeat" }
  | { readonly kind: "project" }
  | null;

export interface TaskRowDetailOptions {
  /** The list already names a period or backlog home (Week, All's sections). */
  readonly hideHome?: boolean;
  /** The row already sits under its day (Upcoming). */
  readonly hideDay?: boolean;
  /** A list of repeating tasks spells the cadence out ("Monthly"). */
  readonly repeatsAsText?: boolean;
  readonly hasProject?: boolean;
}

/**
 * Parts-Spec: one detail only, in this order: a date the list does not
 * already say, a time, a repeat, then the Project.
 */
export function taskRowDetail(
  task: Task,
  today: string,
  options: TaskRowDetailOptions = {},
): TaskRowDetail {
  if (options.repeatsAsText === true && task.recurrence !== undefined) {
    return { kind: "text", text: formatTaskRecurrence(task.recurrence) };
  }
  const home = task.home;
  if (home.kind === "date") {
    // A late task shows its original date ("Dec 15"), in the same grey.
    if (home.date < today) return { kind: "text", text: formatTaskShortDate(home.date) };
    if (home.date !== today && options.hideDay !== true) {
      return { kind: "text", text: formatTaskHome(home, today) };
    }
    if (home.reminderTime !== undefined) {
      return { kind: "text", text: formatTaskTime(home.reminderTime) };
    }
  } else if (options.hideHome !== true) {
    return { kind: "text", text: formatTaskHome(home, today) };
  }
  if (task.recurrence !== undefined) return { kind: "repeat" };
  if (options.hasProject === true) return { kind: "project" };
  return null;
}

export interface TaskListSection {
  readonly key: string;
  readonly label: string;
  readonly tasks: ReadonlyArray<Task>;
  /** Repeating tasks spell out their cadence. */
  readonly repeats?: boolean;
}

function allTasksSectionLabel(home: Task["home"], today: string): string {
  switch (home.kind) {
    case "date":
      return "Scheduled";
    case "period":
      return formatTaskHome(home, today);
    case "backlog":
      return home.horizon === null ? "Someday" : formatTaskHome(home, today);
  }
}

/**
 * Tasks-All: open one-off tasks under their home ("This week", "Someday"),
 * then the repeating ones under Repeats. `open` arrives sorted by home, so
 * a section is a run of the same label.
 */
export function allTasksSections(
  open: ReadonlyArray<Task>,
  recurring: ReadonlyArray<Task>,
  today: string,
): TaskListSection[] {
  const sections: { key: string; label: string; tasks: Task[]; repeats?: boolean }[] = [];
  for (const task of open) {
    const label = allTasksSectionLabel(task.home, today);
    const last = sections[sections.length - 1];
    if (last?.label === label) last.tasks.push(task);
    else sections.push({ key: `${sections.length}:${label}`, label, tasks: [task] });
  }
  if (recurring.length > 0) {
    sections.push({ key: "repeats", label: "Repeats", tasks: [...recurring], repeats: true });
  }
  return sections;
}
