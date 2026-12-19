import type { Task } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ASSISTANT_SUMMARY_TODAY_LIMIT,
  assistantSummaryMemoriesLabel,
  assistantSummarySections,
  assistantSummaryTodayTasks,
  assistantSummaryUnreachableLine,
  assistantSummaryYourMove,
} from "./assistantSummary.ts";

const TODAY = "2026-12-19";
const AT = "2026-12-01T10:00:00.000Z";

const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({
    id,
    title: id,
    status: "todo",
    home: { kind: "date", date: TODAY },
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  }) as Task;

describe("assistantSummarySections", () => {
  it("orders Make decisions, Today, Your move, Projects", () => {
    expect(assistantSummarySections({ decisions: 2, today: 9, yourMove: 4, projects: 2 })).toEqual([
      "decisions",
      "today",
      "your-move",
      "projects",
    ]);
  });

  it("leaves out sections with nothing in them", () => {
    expect(assistantSummarySections({ decisions: 0, today: 3, yourMove: 0, projects: 2 })).toEqual([
      "today",
      "projects",
    ]);
    expect(assistantSummarySections({ decisions: 0, today: 0, yourMove: 0, projects: 0 })).toEqual(
      [],
    );
  });
});

describe("assistantSummaryTodayTasks", () => {
  it("lists open tasks due today or earlier, late ones first", () => {
    const result = assistantSummaryTodayTasks(
      [
        task("today-a", { orderKey: "a" }),
        task("late", { home: { kind: "date", date: "2026-12-10" }, orderKey: "z" }),
        task("tomorrow", { home: { kind: "date", date: "2026-12-20" } }),
        task("done", { status: "completed", completedAt: AT }),
        task("backlog", { home: { kind: "backlog", horizon: "week" } }),
        task("today-b", { orderKey: "b" }),
      ],
      TODAY,
    );
    expect(result.shown.map((item) => item.id)).toEqual(["late", "today-a", "today-b"]);
    expect(result.total).toBe(3);
    expect(result.viewAll).toBe(false);
  });

  it("shows 5, counts the rest and offers View all", () => {
    const tasks = Array.from({ length: 9 }, (_, index) =>
      task(`t${index}`, { orderKey: String.fromCharCode(97 + index) }),
    );
    const result = assistantSummaryTodayTasks(tasks, TODAY);
    expect(ASSISTANT_SUMMARY_TODAY_LIMIT).toBe(5);
    expect(result.shown).toHaveLength(5);
    expect(result.total).toBe(9);
    expect(result.viewAll).toBe(true);
  });
});

describe("assistantSummaryYourMove", () => {
  it("puts Review memories last", () => {
    expect(assistantSummaryYourMove(["a", "b"], 4)).toEqual([
      { kind: "move", move: "a" },
      { kind: "move", move: "b" },
      { kind: "memories", count: 4 },
    ]);
  });

  it("drops the memories row at zero", () => {
    expect(assistantSummaryYourMove(["a"], 0)).toEqual([{ kind: "move", move: "a" }]);
    expect(assistantSummaryYourMove([], 0)).toEqual([]);
    expect(assistantSummaryYourMove([], 2)).toEqual([{ kind: "memories", count: 2 }]);
  });

  it("labels one memory and several", () => {
    expect(assistantSummaryMemoriesLabel(1)).toBe("Review 1 memory");
    expect(assistantSummaryMemoriesLabel(4)).toBe("Review 4 memories");
  });
});

describe("assistantSummaryUnreachableLine", () => {
  it("is null while every machine answers", () => {
    expect(assistantSummaryUnreachableLine([])).toBeNull();
  });

  it("names the machines that can't be reached, once each", () => {
    expect(assistantSummaryUnreachableLine(["Office-1"])).toBe("Can’t reach Office-1 right now.");
    expect(assistantSummaryUnreachableLine(["Office-1", "Office-2", "Office-1"])).toBe(
      "Can’t reach Office-1 and Office-2 right now.",
    );
    expect(assistantSummaryUnreachableLine(["Mac mini", "Office-1", "Office-2"])).toBe(
      "Can’t reach Mac mini, Office-1 and Office-2 right now.",
    );
  });

  it("still says so when a machine has no label", () => {
    expect(assistantSummaryUnreachableLine([" "])).toBe("Can’t reach a machine right now.");
  });
});
