import { parseStatusReply, type ProjectStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyStatusDismissals,
  applyStatusReplyTag,
  describeDecisionDeadline,
  formatStatusAge,
  groupProjectStatuses,
  HOLD_BUTTON_LABEL,
  isRecommendationPending,
  recommendationKey,
  statusDecisionButtonReplyText,
  statusReplyPlacement,
  statusReplyTagFor,
  statusStallFor,
} from "./projectStatus.logic";

const NOW = Date.parse("2026-11-13T18:00:00.000Z");
const OPENED = "2026-11-13T17:00:00.000Z";

function status(overrides: Partial<ProjectStatus> & Pick<ProjectStatus, "id" | "state">) {
  return {
    title: overrides.id,
    summary: "Summary.",
    updatedAt: "2026-11-13T17:50:00.000Z",
    ...overrides,
  } as ProjectStatus;
}

const decision = {
  question: "Retry 3 times?",
  recommendation: "Retry declined cards 3 times over 5 days.",
  answer: "Retry 3 times",
  openedAt: OPENED,
};

it("checks off Done rows in order and undoes only successful changes", async () => {
  const rows = ["first", "stale", "last"].map((id) => status({ id, state: "done" }));
  const checked: string[] = [];
  const changed = await applyStatusDismissals(rows, async (row) => {
    await Promise.resolve();
    checked.push(row.id);
    return row.id !== "stale";
  });
  expect(checked).toEqual(["first", "stale", "last"]);
  const restored: string[] = [];
  await applyStatusDismissals(changed, async (row) => {
    restored.push(row.id);
    return true;
  });
  expect(restored).toEqual(["first", "last"]);
});

describe("groupProjectStatuses", () => {
  it("orders Needs you, In progress, Queued, Done and moves answered questions to In progress", () => {
    const groups = groupProjectStatuses(
      [
        status({ id: "done", state: "done" }),
        status({ id: "checked", state: "done", dismissedAt: OPENED }),
        status({ id: "queued", state: "queued" }),
        status({
          id: "answered",
          state: "needs-you",
          decision: { ...decision, answeredAt: OPENED },
        }),
        status({ id: "ask", state: "needs-you", decision }),
        status({ id: "work", state: "working" }),
      ],
      new Set(),
      NOW,
    );
    expect(groups.map((g) => [g.group, g.statuses.map((s) => s.id)])).toEqual([
      ["needs-you", ["ask"]],
      ["in-progress", ["answered", "work"]],
      ["queued", ["queued"]],
      ["done", ["done"]],
    ]);
  });
});

describe("one-tap answer", () => {
  it("keeps a queued Hold tied to the question the user saw", () => {
    const row = status({ id: "payments", state: "needs-you", decision });
    const text = statusDecisionButtonReplyText(row, decision, HOLD_BUTTON_LABEL);
    expect(parseStatusReply(text)).toMatchObject({
      statusId: row.id,
      revision: Date.parse(OPENED),
      body: "Hold",
    });
    expect(isRecommendationPending({ status: row, queuedTexts: [text], sentKeys: new Set() })).toBe(
      true,
    );
  });

  it.each([
    ["Go with your recommendation: Retry declined cards 3 times over 5 days.", true],
    ["Decline this recommendation.", true],
    ["Try a different approach.", false],
  ])("recognizes queued answers from earlier app versions: %s", (body, pending) => {
    const row = status({ id: "payments", state: "needs-you", decision });
    const queued = `Re: payments [status:payments@${Date.parse(OPENED)}]\n\n${body}`;
    expect(
      isRecommendationPending({ status: row, queuedTexts: [queued], sentKeys: new Set() }),
    ).toBe(pending);
  });

  it("sends the recommendation with the workstream and question version", () => {
    const row = status({ id: "payments", title: "Payments retry", state: "needs-you", decision });
    const text = statusDecisionButtonReplyText(row, decision, decision.answer);
    expect(parseStatusReply(text)).toMatchObject({
      title: "Payments retry",
      body: "Retry 3 times",
      statusId: "payments",
      revision: Date.parse(OPENED),
    });
    expect(isRecommendationPending({ status: row, queuedTexts: [text], sentKeys: new Set() })).toBe(
      true,
    );
    expect(
      isRecommendationPending({
        status: row,
        queuedTexts: [],
        sentKeys: new Set([recommendationKey(row, decision)]),
      }),
    ).toBe(true);
    expect(isRecommendationPending({ status: row, queuedTexts: [], sentKeys: new Set() })).toBe(
      false,
    );
  });
});

describe("replies", () => {
  it("tags a question reply with its version and a header reply with the workstream only", () => {
    const row = status({ id: "pdf", title: "Report PDF export", state: "needs-you", decision });
    expect(statusReplyTagFor(row, true)).toEqual({
      title: "Report PDF export",
      statusId: "pdf",
      openedAt: OPENED,
    });
    expect(statusReplyTagFor(row, false)).toEqual({ title: "Report PDF export", statusId: "pdf" });
    expect(applyStatusReplyTag("Keep them together.", statusReplyTagFor(row, false))).toBe(
      "Re: Report PDF export [status:pdf]\n\nKeep them together.",
    );
    expect(applyStatusReplyTag("Plain.", null)).toBe("Plain.");
  });

  it("places Reply beside a question, an answered question, or in the header", () => {
    expect(statusReplyPlacement(status({ id: "a", state: "needs-you", decision }))).toBe(
      "question",
    );
    expect(
      statusReplyPlacement(
        status({ id: "b", state: "needs-you", decision: { ...decision, answeredAt: OPENED } }),
      ),
    ).toBe("answered");
    expect(statusReplyPlacement(status({ id: "c", state: "working" }))).toBe("header");
  });
});

describe("time labels", () => {
  it("reads ages and an upcoming deadline", () => {
    expect(formatStatusAge("2026-11-13T17:52:00.000Z", NOW)).toBe("8m ago");
    expect(formatStatusAge("2026-11-13T17:59:30.000Z", NOW)).toBe("just now");
    const soon = describeDecisionDeadline(
      { ...decision, deadline: new Date(NOW + 3 * 60 * 60 * 1000).toISOString() },
      NOW,
      "en-US",
    );
    expect(soon?.tone).toBe("pending");
    expect(soon?.text.startsWith("Decide by ")).toBe(true);
    expect(
      describeDecisionDeadline({ ...decision, deadline: "2026-11-13T17:30:00.000Z" }, NOW)?.tone,
    ).toBe("overdue");
  });
});

describe("stalled rows", () => {
  it("groups a stalled row first under In progress", () => {
    const groups = groupProjectStatuses(
      [
        status({ id: "a", state: "working" }),
        status({ id: "b", state: "working" }),
        status({ id: "q", state: "queued" }),
      ],
      new Set(["b", "q"]),
    );
    expect(groups.map((group) => [group.group, group.statuses.map((s) => s.id)])).toEqual([
      ["in-progress", ["b", "q", "a"]],
    ]);
  });

  it("stalls a working row with no agents by its last update", () => {
    const stale = {
      state: "working" as const,
      updatedAt: new Date(NOW - 45 * 60_000).toISOString(),
    };
    expect(statusStallFor(stale, new Map(), NOW, 15)?.reason).toBe("No update for 45m");
    expect(statusStallFor(stale, new Map(), NOW, 0)).toBeNull();
  });
});
