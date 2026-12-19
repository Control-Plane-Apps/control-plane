import type { Task } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { allTasksSections, taskRowDetail } from "./taskRowMeta";

const TODAY = "2026-11-16";
const task = (home: Task["home"], extra: Partial<Task> = {}) => ({ home, ...extra }) as Task;
const monthly = { recurrence: { frequency: "monthly", interval: 1 } } as const;

describe("taskRowDetail", () => {
  it("shows the date of a late task, ahead of its Project", () => {
    const late = task({ kind: "date", date: "2026-11-12", reminderTime: "09:00" });
    expect(taskRowDetail(late, TODAY, { hasProject: true })).toEqual({
      kind: "text",
      text: "Nov 12",
    });
    const yesterday = task({ kind: "date", date: "2026-11-15" });
    expect(taskRowDetail(yesterday, TODAY)).toEqual({ kind: "text", text: "Nov 15" });
  });

  it("shows a time today, then a repeat, then the Project", () => {
    const timed = task({ kind: "date", date: TODAY, reminderTime: "15:00" }, monthly);
    expect(taskRowDetail(timed, TODAY, { hasProject: true })).toEqual({
      kind: "text",
      text: "3:00 PM",
    });
    const repeating = task({ kind: "date", date: TODAY }, monthly);
    expect(taskRowDetail(repeating, TODAY, { hasProject: true })).toEqual({ kind: "repeat" });
    const linked = task({ kind: "date", date: TODAY });
    expect(taskRowDetail(linked, TODAY, { hasProject: true })).toEqual({ kind: "project" });
    expect(taskRowDetail(linked, TODAY)).toBeNull();
  });

  it("drops the day label a row already sits under (Upcoming)", () => {
    const gym = task({ kind: "date", date: "2026-11-18" });
    expect(taskRowDetail(gym, TODAY)).not.toBeNull();
    expect(taskRowDetail(gym, TODAY, { hideDay: true })).toBeNull();
    const timed = task({ kind: "date", date: "2026-11-18", reminderTime: "07:00" });
    expect(taskRowDetail(timed, TODAY, { hideDay: true })).toEqual({
      kind: "text",
      text: "7:00 AM",
    });
  });

  it("names the cadence in a list of repeats, and hides a home the list already names", () => {
    const repeating = task({ kind: "date", date: "2026-11-19" }, monthly);
    expect(taskRowDetail(repeating, TODAY, { repeatsAsText: true })).toEqual({
      kind: "text",
      text: "Monthly",
    });
    const committed = task({
      kind: "period",
      horizon: "week",
      startsOn: "2026-11-16",
      endsOn: "2026-11-22",
    });
    expect(taskRowDetail(committed, TODAY, { hideHome: true })).toBeNull();
    expect(taskRowDetail(committed, TODAY)).toEqual({ kind: "text", text: "This week" });
  });
});

describe("allTasksSections", () => {
  it("groups open tasks by home and puts repeats last", () => {
    const week = task({ kind: "period", horizon: "week", startsOn: TODAY, endsOn: "2026-11-22" });
    const someday = task({ kind: "backlog", horizon: null });
    const monthBacklog = task({ kind: "backlog", horizon: "month" });
    const repeating = task({ kind: "date", date: TODAY }, monthly);
    const sections = allTasksSections(
      [week, week, monthBacklog, someday],
      [repeating],
      TODAY,
    );
    expect(sections.map((section) => [section.label, section.tasks.length])).toEqual([
      ["This week", 2],
      ["Month backlog", 1],
      ["Someday", 1],
      ["Repeats", 1],
    ]);
    expect(sections.at(-1)?.repeats).toBe(true);
  });
});
