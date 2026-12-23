import type { ProjectStatus } from "@cp/contracts";

// A synthetic board.
const row = (id: string, title: string, nextDeploy: boolean, rest: Partial<ProjectStatus> = {}) =>
  ({
    id,
    title,
    summary: "Work is moving along.",
    kind: "in-progress",
    state: "working",
    updatedAt: "2026-01-01T09:00:00.000Z",
    nextDeploy,
    ...rest,
  }) as ProjectStatus;

export const boardRows: ProjectStatus[] = [
  row("calendar", "Calendar links", true),
  row("export", "Export to PDF", true),
  row("offline", "Offline notes and sync", true),
  row("dark", "Dark mode", false),
  row("search", "Faster search", false),
  row("billing", "Billing emails", false),
  row("invoice", "Billing history", false),
  row("logo", "Pick a logo", true, {
    kind: "decide",
    state: "needs-you",
    decision: {
      question: "Which logo?",
      recommendation: "Use the blue one.",
      openedAt: "2026-01-01T09:00:00.000Z",
    },
  }),
  row("login", "Login page refresh", true, { kind: "done", state: "done" }),
  row("sidebar", "Sidebar icons", false, {
    kind: "done",
    state: "done",
    dismissedAt: "2026-01-01T09:00:00.000Z",
  }),
  row("weekly", "Weekly summary", true, { scheduleId: "weekly" }),
  row("listing", "Store listing", false, {
    kind: "your-move",
    state: "needs-you",
    action: "Approve the new text.",
  }),
];
