import {
  EnvironmentId,
  ThreadId,
  type StatusRemoteAgent,
  parseStatusReply,
  type ProjectStatus,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyStatusReplyTag,
  describeDecisionDeadline,
  describeRemoteAgent,
  describeLiveAgent,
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
        status({ id: "move", state: "needs-you" }),
        status({ id: "wait", state: "queued", kind: "waiting", waitingOn: "Partner" }),
      ],
      new Set(),
    );
    expect(groups.map((g) => [g.group, g.statuses.map((s) => s.id)])).toEqual([
      ["needs-you", ["ask"]],
      ["your-move", ["move"]],
      ["in-progress", ["answered", "work"]],
      ["waiting", ["wait"]],
      ["queued", ["queued"]],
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
    expect(statusReplyTagFor(row, "answer")).toEqual({
      title: "Report PDF export",
      statusId: "pdf",
      openedAt: OPENED,
    });
    expect(statusReplyTagFor(row, "header")).toEqual({
      title: "Report PDF export",
      statusId: "pdf",
    });
    expect(applyStatusReplyTag("Keep them together.", statusReplyTagFor(row, "header"))).toBe(
      "Re: Report PDF export [status:pdf]\n\nKeep them together.",
    );
    expect(applyStatusReplyTag("Plain.", null)).toBe("Plain.");
  });

  it("keeps two clarifications unversioned across changed wording and leaves the subsequent answer versioned", () => {
    const row = status({ id: "pdf", title: "Report export", state: "needs-you", decision });
    const updated = {
      ...row,
      decision: {
        ...decision,
        question: "Approve this layout?",
        openedAt: "2026-11-13T17:30:00.000Z",
      },
    };
    const first = statusReplyTagFor(row, "ask");
    const second = statusReplyTagFor(updated, "ask");
    expect(first).toEqual(second);
    expect(first.asking).toBe(true);
    expect(
      parseStatusReply(
        applyStatusReplyTag("After the wording changed?", {
          ...first,
          openedAt: updated.decision.openedAt,
        }),
      )?.revision,
    ).toBeUndefined();
    const queuedTexts = [
      applyStatusReplyTag("Which file?", first),
      applyStatusReplyTag("Hold", second),
    ];
    for (const text of queuedTexts) {
      expect(parseStatusReply(text)?.statusId).toBe("pdf");
      expect(parseStatusReply(text)?.revision).toBeUndefined();
    }
    expect(isRecommendationPending({ status: updated, queuedTexts, sentKeys: new Set() })).toBe(
      false,
    );
    const answer = applyStatusReplyTag("Hold", statusReplyTagFor(updated, "answer"));
    expect(parseStatusReply(answer)?.revision).toBe(Date.parse(updated.decision.openedAt));
    expect(
      isRecommendationPending({
        status: updated,
        queuedTexts: [...queuedTexts, answer],
        sentKeys: new Set(),
      }),
    ).toBe(true);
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

it("shows local attention states and keeps ordinary labels compact", () => {
  type Shell = NonNullable<Parameters<typeof describeLiveAgent>[0]>;
  const shell: Shell = {
    title: "Field report",
    archivedAt: null,
    settledAt: null,
    latestTurn: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    session: null,
    backgroundLiveness: null,
  };
  expect(describeLiveAgent({ ...shell, hasPendingApprovals: true })?.label).toBe(
    "Field report · needs approval",
  );
  expect(describeLiveAgent({ ...shell, hasPendingUserInput: true })?.label).toBe(
    "Field report · needs input",
  );
  expect(
    describeLiveAgent({ ...shell, session: { status: "error" } as Shell["session"] })?.label,
  ).toBe("Field report · failed");
  expect(describeLiveAgent({ ...shell, backgroundLiveness: "monitoring" })?.label).toBe(
    "Field report",
  );
});

describe("remote linked agent labels", () => {
  const agent: StatusRemoteAgent = {
    title: "Field report",
    threadId: ThreadId.make("worker"),
    machineId: EnvironmentId.make("pc"),
    machineLabel: "NickPC",
    state: "open",
    phase: "running",
    createdAt: "2026-12-02T12:00:00.000Z",
    lastActivityAt: null,
    endedAt: null,
  };

  const now = Date.parse(agent.createdAt);

  it("shows the same compact working label with and without a route", () => {
    const open = describeRemoteAgent(agent, "connected", true, now);
    expect(open).toEqual({
      label: "Field report",
      tone: "working",
      description: "Field report · running · NickPC",
      canOpen: true,
    });
    const unpaired = describeRemoteAgent(agent, undefined, false, now);
    expect(unpaired).toEqual({
      ...open,
      canOpen: false,
      description:
        "Field report · running · NickPC. Add NickPC under Settings, Connections to open this thread",
    });
    expect(describeRemoteAgent(agent, "disconnected", true, now).description).toContain(
      "Reconnect to NickPC",
    );
    expect(describeRemoteAgent(agent, "connected", false, now).canOpen).toBe(false);
  });

  it("names attention states beside the title", () => {
    for (const [phase, state] of [
      ["waiting_for_approval", "needs approval"],
      ["waiting_for_input", "needs input"],
      ["failed", "failed"],
    ] as const) {
      expect(describeRemoteAgent({ ...agent, phase }, "connected", true, now)).toMatchObject({
        label: `${agent.title} · ${state}`,
        tone: "attention",
        description: `Field report · ${phase.replaceAll("_", " ")} · NickPC`,
      });
    }
  });

  it("preserves the last observed presentation through the grace period and shows Offline at expiry", () => {
    const outage = { ...agent, unreachableSince: agent.createdAt };
    expect(describeRemoteAgent(outage, undefined, false, now + 59_999)).toEqual(
      describeRemoteAgent(agent, undefined, false, now),
    );
    expect(describeRemoteAgent(outage, undefined, false, now + 60_000)).toMatchObject({
      label: "Field report · Offline",
      tone: "attention",
    });
    expect(
      describeRemoteAgent({ ...outage, phase: "stale" }, undefined, false, now + 59_999).label,
    ).toBe(agent.title);
    expect(
      describeRemoteAgent({ ...outage, state: "settled" }, undefined, false, now + 60_000),
    ).toMatchObject({
      label: agent.title,
      tone: "idle",
    });
  });
});
