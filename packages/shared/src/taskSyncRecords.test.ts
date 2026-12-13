import { describe, expect, it } from "vite-plus/test";

import {
  orderKeyForSortOrder,
  controlPlaneIntentsFromLucive,
  controlPlaneTasksFromLucive,
  lucivePlacementOf,
  luciveRecurrenceOf,
  type LuciveWireTask,
} from "./taskSyncRecords.ts";

const AT = "2026-11-13T12:00:00.000Z";
const wire = (id: string, extra: Partial<LuciveWireTask> = {}): LuciveWireTask => ({
  id,
  title: id,
  notes: null,
  status: "todo",
  scheduledDate: null,
  reminderTime: null,
  backlogHorizon: null,
  completedAt: null,
  sortOrder: 0,
  isTemplate: false,
  templateId: null,
  recurrence: null,
  createdAt: AT,
  updatedAt: AT,
  deletedAt: null,
  ...extra,
});

describe("orderKeyForSortOrder", () => {
  it("keeps numeric order as string order, stable per value", () => {
    const values = [-5, -0.5, 0, 0.25, 1, 2, 10, 1000.5];
    const keys = values.map(orderKeyForSortOrder);
    expect([...keys].sort()).toEqual(keys);
    expect(orderKeyForSortOrder(2)).toBe(orderKeyForSortOrder(2));
    expect(keys.every((k) => /^[a-z]*[b-z]$/.test(k))).toBe(true);
  });
});

describe("Lucive mapping", () => {
  const state = {
    tasks: [
      wire("day", { scheduledDate: "2026-11-13", reminderTime: "09:30", sortOrder: 2 }),
      wire("committed", { title: " Review  ", sortOrder: 1 }),
      wire("month-backlog", { backlogHorizon: "month", sortOrder: 3 }),
      wire("template", {
        isTemplate: true,
        recurrence: { frequency: "weekly", interval: 1, anchor: "calendar" },
      }),
      wire("instance", { templateId: "template", scheduledDate: "2026-11-16", sortOrder: 4 }),
      wire("gone", { deletedAt: AT }),
    ],
    periods: [
      {
        id: "w46",
        horizon: "week" as const,
        startsOn: "2026-11-09",
        endsOn: "2026-11-15",
        focus: "Ship payments.",
        state: "open" as const,
        updatedAt: AT,
        deletedAt: null,
      },
    ],
    memberships: [
      {
        id: "m1",
        periodId: "w46",
        taskId: "committed",
        role: "commitment" as const,
        sortOrder: 0,
        deletedAt: null,
      },
    ],
  };

  it("gives each live task one home and its series' rule, in Lucive's order", () => {
    const tasks = controlPlaneTasksFromLucive(state, "2026-11-13");
    expect(tasks.map((t) => t.id)).toEqual(["committed", "day", "month-backlog", "instance"]);
    expect(tasks[0]!.title).toBe("Review");
    expect(tasks[0]!.home).toEqual({
      kind: "period",
      horizon: "week",
      startsOn: "2026-11-09",
      endsOn: "2026-11-15",
    });
    expect(tasks[1]!.home).toEqual({ kind: "date", date: "2026-11-13", reminderTime: "09:30" });
    expect(tasks[2]!.home).toEqual({ kind: "backlog", horizon: "month" });
    expect(tasks[3]!.recurrence).toEqual({ frequency: "weekly", interval: 1 });
    expect(tasks[3]!.seriesId).toBe("template");
    expect(tasks[0]!.orderKey! < tasks[1]!.orderKey!).toBe(true);
    expect(tasks[1]!.importSource).toEqual({ kind: "lucive", id: "day" });
  });

  it("reads period focus lines as intents and writes homes back as placements", () => {
    expect(controlPlaneIntentsFromLucive(state)).toEqual([
      { horizon: "week", startsOn: "2026-11-09", text: "Ship payments.", updatedAt: AT },
    ]);
    expect(lucivePlacementOf({ kind: "date", date: "2026-11-14", reminderTime: "09:00" })).toEqual({
      scheduledDate: "2026-11-14",
      reminderTime: "09:00",
      backlogHorizon: null,
      commitment: null,
    });
    expect(
      lucivePlacementOf({
        kind: "period",
        horizon: "month",
        startsOn: "2026-11-01",
        endsOn: "2026-11-30",
      }).commitment,
    ).toEqual({ horizon: "month", startsOn: "2026-11-01" });
  });
});

describe("Lucive repeat end conditions", () => {
  it("pulls a series' end rule and counts its live occurrences", () => {
    const tasks = controlPlaneTasksFromLucive(
      {
        tasks: [
          wire("tpl", {
            isTemplate: true,
            recurrence: {
              frequency: "daily",
              interval: 1,
              endAfterCount: 5,
              endAfterDate: "2026-12-31T00:00:00.000Z",
            },
          }),
          wire("done-1", {
            templateId: "tpl",
            status: "completed",
            completedAt: AT,
            scheduledDate: "2026-11-11",
          }),
          wire("skipped", { templateId: "tpl", scheduledDate: "2026-11-12", deletedAt: AT }),
          wire("open", { templateId: "tpl", scheduledDate: "2026-11-13" }),
        ],
        periods: [],
        memberships: [],
      },
      "2026-11-13",
    );
    const open = tasks.find((task) => task.id === "open")!;
    expect(open.recurrence).toEqual({
      frequency: "daily",
      interval: 1,
      endAfterCount: 5,
      endAfterDate: "2026-12-31",
      occurrence: 2,
    });
  });

  it("pushes the end rule without Control Plane's occurrence count", () => {
    expect(
      luciveRecurrenceOf({
        frequency: "weekly",
        interval: 2,
        daysOfWeek: [1],
        endAfterCount: 4,
        endAfterDate: "2027-01-31",
        occurrence: 3,
      }),
    ).toEqual({
      frequency: "weekly",
      interval: 2,
      anchor: "calendar",
      daysOfWeek: [1],
      endAfterCount: 4,
      endAfterDate: "2027-01-31",
    });
  });
});
