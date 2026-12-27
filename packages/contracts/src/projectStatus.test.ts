import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProjectStatusUpdatedPayload } from "./orchestration.ts";

import {
  answeredLabel,
  remoteStatusAgentShell,
  isStatusAgentLive,
  StatusRemoteAgent,
  ProjectStatus,
  ProjectStatusKind,
  showsYourMoveAsStuck,
  statusDecisionContext,
  statusStateForKind,
  isStatusBoardVisible,
  composerReplyLabel,
  statusReplyDisplayTitle,
  countStatusesNeedingUser,
  isStatusMessageId,
  isStatusNeedingUser,
  parseStatusReply,
  PROJECT_STATUS_STALL_MINUTES_DEFAULT,
  recommendedAnswerLabel,
  isStatusRecommendationBody,
  recommendationReplyText,
  sortProjectStatuses,
  STATUS_REFRESH_PROMPT,
  statusBoardSignature,
  statusRefreshBlockReason,
  type StatusAgentShell,
  statusReminderMessageId,
  statusReplyText,
  statusStallMessageId,
  statusStallMinutesOf,
  statusStallOf,
} from "./projectStatus.ts";

describe("project status helpers", () => {
  it("shows the stuck indicator for current and legacy user actions only", () => {
    expect(showsYourMoveAsStuck({ state: "needs-you", kind: "your-move" })).toBe(true);
    expect(showsYourMoveAsStuck({ state: "needs-you" })).toBe(true);
    expect(showsYourMoveAsStuck({ state: "working" })).toBe(false);
    expect(
      showsYourMoveAsStuck({
        state: "needs-you",
        decision: { question: "Ship?", recommendation: "Yes", openedAt: "2026-12-21T00:00:00Z" },
      }),
    ).toBe(false);
  });

  it("uses a single linked thread title and falls back when the destination is ambiguous or gone", () => {
    const a = ThreadId.make("a");
    const b = ThreadId.make("b");
    const lookup = (id: ThreadId) => (id === a ? "NC repair requests (Derek)" : null);
    const title = (agents: ThreadId[]) =>
      statusReplyDisplayTitle("Review form", { agents, state: "working" }, lookup);
    expect(composerReplyLabel(title([a]), "Coordinator")).toBe("NC repair requests (Derek)");
    expect(composerReplyLabel(title([a, b]), "Coordinator")).toBe("Review form (Coordinator)");
    expect(composerReplyLabel("Repair form (Derek)", "You")).toBe("Repair form (Derek) (You)");
    expect(composerReplyLabel("Room scan (week goal: ship)", "Coordinator")).toBe(
      "Room scan (week goal: ship) (Coordinator)",
    );
    expect(
      statusReplyDisplayTitle("Share sample report", { state: "needs-you", agents: [a] }, lookup),
    ).toBe("Share sample report");
    expect(
      statusReplyDisplayTitle(
        "Choose report layout",
        { state: "needs-you", kind: "decide", agents: [a] },
        lookup,
      ),
    ).toBe("Choose report layout");
    expect(title([b])).toBe("Review form");
    expect(title([])).toBe("Review form");
  });

  it("round-trips a composer reply and leaves ordinary messages alone", () => {
    const text = statusReplyText("Payouts", "Pilot, but only three inspectors.\n\nHold 1099s.");
    expect(parseStatusReply(text)).toEqual({
      title: "Payouts",
      body: "Pilot, but only three inspectors.\n\nHold 1099s.",
    });
    expect(parseStatusReply(`Ultrathink:\n${text}`)?.title).toBe("Payouts");
    expect(parseStatusReply("Re: the email from Friday, can you check?")).toBeNull();
    const tagged = statusReplyText("Payouts", "Pilot.", {
      statusId: "payouts",
      openedAt: "2026-10-28T12:00:00.000Z",
    });
    expect(tagged.split("\n")[0]).toBe("Re: Payouts [status:payouts@1793188800000]");
    expect(parseStatusReply(tagged)).toEqual({
      title: "Payouts",
      body: "Pilot.",
      statusId: "payouts",
      revision: 1793188800000,
    });
    expect(
      parseStatusReply(statusReplyText("PDF export", "Any update?", { statusId: "pdf" })),
    ).toEqual({ title: "PDF export", body: "Any update?", statusId: "pdf" });
    const longTitle = "Repair scope ".repeat(10) + "and\nreview";
    expect(parseStatusReply(statusReplyText(longTitle, "Ready", { statusId: "repairs" }))).toEqual({
      title: longTitle.replace("\n", " "),
      body: "Ready",
      statusId: "repairs",
    });
    expect(parseStatusReply(statusReplyText(longTitle, "Ordinary email"))).toBeNull();
    expect(parseStatusReply("Where are we on payouts?")).toBeNull();
  });

  it("puts waiting-on-you first and counts it, keeping order otherwise", () => {
    const statuses = [
      { id: "a", state: "done" as const },
      { id: "b", state: "needs-you" as const },
      { id: "c", state: "working" as const },
      { id: "d", state: "queued" as const },
      { id: "e", state: "needs-you" as const },
    ];
    expect(sortProjectStatuses(statuses).map((status) => status.id)).toEqual([
      "b",
      "e",
      "c",
      "d",
      "a",
    ]);
    expect(countStatusesNeedingUser(statuses)).toBe(2);
    expect(
      countStatusesNeedingUser([
        ...statuses,
        { state: "needs-you" as const, decision: { answeredAt: "2026-11-09T00:00:00.000Z" } },
      ]),
    ).toBe(2);
    expect(countStatusesNeedingUser(undefined)).toBe(0);
  });

  it("needs the user only for an unanswered, visible needs-you record", () => {
    const at = "2026-11-16T14:30:12.858Z";
    expect(isStatusNeedingUser({ state: "needs-you", decision: {} })).toBe(true);
    expect(isStatusNeedingUser({ state: "needs-you" })).toBe(true);
    expect(isStatusNeedingUser({ state: "needs-you", decision: { answeredAt: at } })).toBe(false);
    expect(isStatusNeedingUser({ state: "needs-you", dismissedAt: at })).toBe(false);
    expect(isStatusNeedingUser({ state: "working", decision: {} })).toBe(false);
    expect(isStatusNeedingUser({ state: "done", decision: {} })).toBe(false);
  });

  it("names one reminder per decision version", () => {
    expect(statusReminderMessageId("p", "payouts", "2026-10-28T12:00:00.000Z")).toBe(
      "cp-status:p:payouts:1793188800000",
    );
  });
});

describe("older status events", () => {
  it("still decode on replay: long lines and no answer label", () => {
    const payload = {
      projectId: "p",
      statusId: "release",
      status: {
        id: "release",
        title: "Release 18.6",
        state: "needs-you",
        summary: "x".repeat(200),
        decision: {
          question: "y".repeat(200),
          recommendation: "Ship once green",
          openedAt: "2026-11-09T12:00:00.000Z",
        },
        updatedAt: "2026-11-09T12:00:00.000Z",
      },
    };
    const decoded = decodeUpdated(payload);
    expect(decoded.status?.summary).toHaveLength(200);
    expect(decoded.status?.decision?.answer).toBeUndefined();
  });
});

describe("statusStallOf", () => {
  const NOW_MS = Date.parse("2026-11-16T12:00:00.000Z");
  const ago = (minutes: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(NOW_MS - minutes * 60_000));
  const idleAgent = (completedMinutesAgo: number): StatusAgentShell => ({
    archivedAt: null,
    settledAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    backgroundLiveness: null,
    session: { status: "ready", updatedAt: ago(completedMinutesAgo) },
    latestTurn: {
      requestedAt: ago(completedMinutesAgo + 30),
      startedAt: ago(completedMinutesAgo + 30),
      completedAt: ago(completedMinutesAgo),
    },
  });
  const working = (updatedMinutesAgo: number, agents?: ReadonlyArray<string>) => ({
    state: "working" as const,
    updatedAt: ago(updatedMinutesAgo),
    ...(agents !== undefined ? { agents } : {}),
  });

  it("uses the first failed observation for both the reconnect grace and the stall timer", () => {
    const row = working(180, ["remote"]);
    const peer = decodeRemoteAgent({
      threadId: "remote",
      machineId: "peer",
      machineLabel: "Test machine",
      title: "Test worker",
      phase: "stale",
      state: "open",
      createdAt: ago(200),
      lastActivityAt: ago(150),
      endedAt: null,
      unreachableSince: ago(0),
    });
    const observe = (minutes: number) => remoteStatusAgentShell(peer, NOW_MS + minutes * 60_000);
    expect(isStatusAgentLive(observe(0.5))).toBe(true);
    expect(isStatusAgentLive(observe(1))).toBe(false);
    expect(statusStallOf(row, [observe(14)], NOW_MS + 14 * 60_000, 15)).toBeNull();
    expect(statusStallOf(row, [observe(15)], NOW_MS + 15 * 60_000, 15)).toMatchObject({
      sinceMs: NOW_MS,
      reason: "Cannot confirm agent activity for 15m",
    });
  });

  it("stalls a working row once its agents have all stopped for the threshold", () => {
    const row = working(180, ["agent-a"]);
    expect(statusStallOf(row, [idleAgent(14)], NOW_MS, 15)).toBeNull();
    expect(statusStallOf(row, [idleAgent(15)], NOW_MS, 15)).toEqual({
      kind: "agents-stopped",
      sinceMs: NOW_MS - 15 * 60_000,
      reason: "No agent running for 15m",
    });
    expect(statusStallOf(row, [idleAgent(120)], NOW_MS, 15)?.reason).toBe(
      "No agent running for 2h",
    );
  });

  it("never stalls while any linked agent is live, or waits on the user", () => {
    const row = working(180, ["a", "b"]);
    const running = { ...idleAgent(60), session: { status: "running", updatedAt: ago(60) } };
    expect(statusStallOf(row, [idleAgent(60), running], NOW_MS, 15)).toBeNull();
    const asking = { ...idleAgent(60), hasPendingApprovals: true };
    expect(statusStallOf(row, [asking], NOW_MS, 15)).toBeNull();
    const background = { ...idleAgent(60), backgroundLiveness: "working" as const };
    expect(statusStallOf(row, [background], NOW_MS, 15)).toBeNull();
  });

  it("counts failed, settled, archived and deleted agents as not running", () => {
    const row = working(180, ["a"]);
    const failed = { ...idleAgent(60), session: { status: "error", updatedAt: ago(60) } };
    expect(statusStallOf(row, [failed], NOW_MS, 15)?.kind).toBe("agents-stopped");
    expect(statusStallOf(row, [{ ...idleAgent(60), archivedAt: ago(60) }], NOW_MS, 15)).not.toBe(
      null,
    );
    // A deleted agent is null: the clock runs from the row's own update.
    expect(statusStallOf(row, [null], NOW_MS, 15)?.sinceMs).toBe(NOW_MS - 180 * 60_000);
  });

  it("restarts the clock from a newer row update", () => {
    expect(statusStallOf(working(5, ["a"]), [idleAgent(120)], NOW_MS, 15)).toBeNull();
    expect(statusStallOf(working(20, ["a"]), [idleAgent(120)], NOW_MS, 15)?.reason).toBe(
      "No agent running for 20m",
    );
  });

  it("uses time since the last update for a working row with no agents", () => {
    expect(statusStallOf(working(14), [], NOW_MS, 15)).toBeNull();
    expect(statusStallOf(working(45), [], NOW_MS, 15)).toEqual({
      kind: "no-agents",
      sinceMs: NOW_MS - 45 * 60_000,
      reason: "No update for 45m",
    });
  });

  it("stalls a queued row only when it has agents, and never done, needs-you or checked-off rows", () => {
    const queued = { state: "queued" as const, updatedAt: ago(600) };
    expect(statusStallOf(queued, [], NOW_MS, 15)).toBeNull();
    expect(statusStallOf({ ...queued, agents: ["a"] }, [idleAgent(60)], NOW_MS, 15)).not.toBeNull();
    for (const state of ["done", "needs-you"] as const) {
      expect(statusStallOf({ state, updatedAt: ago(600) }, [], NOW_MS, 15)).toBeNull();
    }
    expect(statusStallOf({ ...working(600), dismissedAt: ago(1) }, [], NOW_MS, 15)).toBeNull();
  });

  it("is off at 0 minutes, and the setting falls back to the default", () => {
    expect(statusStallOf(working(600), [], NOW_MS, 0)).toBeNull();
    expect(statusStallMinutesOf(undefined)).toBe(PROJECT_STATUS_STALL_MINUTES_DEFAULT);
    expect(statusStallMinutesOf(-3)).toBe(PROJECT_STATUS_STALL_MINUTES_DEFAULT);
    expect(statusStallMinutesOf(0)).toBe(0);
    expect(statusStallMinutesOf(30)).toBe(30);
  });

  it("keys one nudge per row and stall start", () => {
    expect(statusStallMessageId("p", "payouts", 1_700_000_000_000)).toBe(
      "cp-status:p:payouts:stalled:1700000000000",
    );
    expect(isStatusMessageId(statusStallMessageId("p", "payouts", 1))).toBe(true);
  });
});

describe("answer labels", () => {
  it("labels the open question's button as an action, never a done state", () => {
    expect(recommendedAnswerLabel({ answer: "Sent it" })).toBe("Sent it");
    expect(recommendedAnswerLabel({})).toBe("Go with recommendation");
  });

  it("matches a button label for the current question including older client wording", () => {
    const decision = {
      answer: "Browser paired",
      recommendation: "Pair the browser first",
      openedAt: "2026-10-28T12:00:00.000Z",
    };
    expect(recommendationReplyText({ id: "browser", title: "Browser" }, decision)).toBe(
      "Re: Browser [status:browser@1793188800000]\n\nBrowser paired",
    );
    expect(isStatusRecommendationBody("Browser paired", decision)).toBe(true);
    expect(
      isStatusRecommendationBody("Go with your recommendation: Pair the browser first", decision),
    ).toBe(true);
    expect(isStatusRecommendationBody("Go with your recommendation: another plan", decision)).toBe(
      false,
    );
    expect(isStatusRecommendationBody("Answer: another plan", decision)).toBe(false);
  });

  it("shows an answered state only once the user actually answered", () => {
    expect(answeredLabel({ answer: "Sent it" })).toBeNull();
    expect(
      answeredLabel({
        answer: "Sent it",
        answeredAt: "2026-11-16T12:00:00.000Z",
        answeredWith: "recommendation",
      }),
    ).toBe("You answered: Sent it");
    expect(
      answeredLabel({
        answer: "Sent it",
        answeredAt: "2026-11-16T12:00:00.000Z",
        answeredWith: "reply",
      }),
    ).toBe("You replied");
    // Answers recorded before answeredWith existed.
    expect(answeredLabel({ answeredAt: "2026-11-16T12:00:00.000Z" })).toBe("You replied");
  });
});

describe("status refresh", () => {
  const row = (id: string, updatedAt: string, dismissedAt?: string) => ({
    id,
    updatedAt,
    ...(dismissedAt === undefined ? {} : { dismissedAt }),
  });

  it("asks the coordinator to check its agents and prune finished rows", () => {
    expect(STATUS_REFRESH_PROMPT).toContain("cp_agent_list");
    expect(STATUS_REFRESH_PROMPT).toContain("cp_agent_read");
    expect(STATUS_REFRESH_PROMPT).toContain("mark finished rows done");
    expect(STATUS_REFRESH_PROMPT).not.toContain("\u2014");
  });

  it("changes the board signature when a row updates, appears, goes or is checked off", () => {
    const base = [row("a", "2026-11-23T10:00:00.000Z"), row("b", "2026-11-23T10:00:00.000Z")];
    const sig = statusBoardSignature(base);
    expect(statusBoardSignature([...base].reverse())).toBe(sig);
    expect(statusBoardSignature([row("a", "2026-11-23T10:05:00.000Z"), base[1]!])).not.toBe(sig);
    expect(statusBoardSignature([...base, row("c", "2026-11-23T10:00:00.000Z")])).not.toBe(sig);
    expect(statusBoardSignature([base[0]!])).not.toBe(sig);
    expect(
      statusBoardSignature([
        base[0]!,
        row("b", "2026-11-23T10:00:00.000Z", "2026-11-23T10:06:00.000Z"),
      ]),
    ).not.toBe(sig);
    expect(statusBoardSignature(undefined)).toBe("");
  });

  it("blocks the refresh only while the coordinator's machine is away", () => {
    expect(statusRefreshBlockReason("connected")).toBeNull();
    expect(statusRefreshBlockReason(null)).toBeNull();
    expect(statusRefreshBlockReason("reconnecting")).toMatch(/Reconnecting/);
    expect(statusRefreshBlockReason("offline")).toMatch(/offline/);
    expect(statusRefreshBlockReason("error")).toMatch(/offline/);
  });
});

const decodeRemoteAgent = Schema.decodeUnknownSync(StatusRemoteAgent);
const decodeStatus = Schema.decodeUnknownSync(ProjectStatus);
const decodeUpdated = Schema.decodeUnknownSync(ProjectStatusUpdatedPayload);

describe("status wire compatibility", () => {
  // Field set from desktop 0.0.100, also used by the previous mobile bundle.
  const statusId = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/));
  const legacy = Schema.Struct({
    id: statusId,
    title: TrimmedNonEmptyString,
    state: Schema.Literals(["needs-you", "working", "done", "queued"]),
    summary: TrimmedNonEmptyString,
    detail: Schema.optional(TrimmedNonEmptyString),
    agents: Schema.optional(Schema.Array(ThreadId)),
    decision: Schema.optional(
      Schema.Struct({
        question: TrimmedNonEmptyString,
        recommendation: TrimmedNonEmptyString,
        answer: Schema.optional(TrimmedNonEmptyString),
        why: Schema.optional(TrimmedNonEmptyString),
        deadline: Schema.optional(IsoDateTime),
        openedAt: IsoDateTime,
        autoAccept: Schema.optional(
          Schema.Struct({ openedAt: IsoDateTime, enabledAt: IsoDateTime }),
        ),
        answeredAt: Schema.optional(IsoDateTime),
        answerSource: Schema.optional(
          Schema.Struct({
            kind: Schema.Literal("remote-user"),
            environmentId: TrimmedNonEmptyString,
            label: Schema.String,
            threadId: ThreadId,
          }),
        ),
        answeredWith: Schema.optional(Schema.Literals(["recommendation", "reply"])),
        deadlineHandled: Schema.optional(
          Schema.Struct({ at: IsoDateTime, outcome: Schema.Literals(["reminded", "accepted"]) }),
        ),
      }),
    ),
    updatedAt: IsoDateTime,
    dismissedAt: Schema.optional(IsoDateTime),
  });
  const oldPayload = Schema.Struct({
    projectId: ProjectId,
    statusId,
    status: Schema.NullOr(legacy),
  });
  const decodeLegacy = Schema.decodeUnknownSync(oldPayload);
  const oldRow = {
    id: "pdf",
    title: "Export",
    state: "done",
    summary: "Shipped",
    updatedAt: "2026-11-16T12:00:00.000Z",
  };
  it("accepts old records and lets the old decoder read new events", () => {
    expect(decodeStatus(oldRow)).toEqual(oldRow);
    const newRow = { ...oldRow, doneAt: oldRow.updatedAt, pinned: true };
    const payload = { projectId: "p", statusId: "pdf", status: newRow };
    expect(decodeUpdated(payload)).toEqual(payload);
    expect(decodeLegacy(payload)).toEqual({ ...payload, status: oldRow });
  });
  it("decodes all six kinds through the frozen legacy row and event schemas", () => {
    for (const kind of ProjectStatusKind.literals) {
      const state = statusStateForKind(kind);
      const decision = { question: "Ship?", recommendation: "Ship", openedAt: oldRow.updatedAt };
      const previous = { ...oldRow, state, ...(kind === "decide" ? { decision } : {}) };
      const status = {
        ...previous,
        kind,
        kindSince: oldRow.updatedAt,
        ...(kind === "your-move" ? { action: "Call Anna", url: "https://example.com" } : {}),
        ...(kind === "waiting" ? { waitingOn: "Anna" } : {}),
      };
      const payload = { projectId: "p", statusId: "pdf", status };
      expect(decodeUpdated(payload)).toEqual(payload);
      expect(decodeLegacy(payload)).toEqual({ ...payload, status: previous });
    }
  });
  it("hides finished work immediately, including pinned and legacy records", () => {
    const decoded = decodeStatus(oldRow);
    expect(isStatusBoardVisible(decoded)).toBe(false);
    const pinned = { ...decoded, pinned: true };
    expect(isStatusBoardVisible(pinned)).toBe(false);
    expect(isStatusBoardVisible({ ...decoded, state: "working" })).toBe(true);
    expect(isStatusBoardVisible({ ...decoded, state: "working", scheduleId: "daily" })).toBe(false);
  });
});

it("shows a plain reason on a question and hides only internal records", () => {
  for (const reason of [
    "This blocks the 0.0.142 release.",
    "It keeps the scope small.",
    "Customers need receipts.",
    "5 of 6 checks passed, so this is the last step.",
    "Work is blocked until you choose.",
    "It affects 2500000 rows.",
    "This is the #1 request from customers.",
  ]) {
    expect(statusDecisionContext(undefined, reason)).toBe(reason);
    expect(statusDecisionContext(reason, undefined)).toBe(reason);
  }
  for (const reason of [
    "Fixed in 027fa03f28.",
    "See thread f7281677-e09f-84f6-aed7-404f5564b85b.",
    "threadId 12",
    "Assignment ID: old-code",
    "Receipt revision 3 was accepted.",
    "Receipt: accepted",
    "scopeVersion 2",
    "scope v2",
    "cp-agent-message:abc:run",
    "PR #367 needs it.",
    " ",
  ])
    expect(statusDecisionContext(undefined, reason)).toBe("");
  expect(statusDecisionContext("The report is ready.", "Fixed in 027fa03f28.")).toBe(
    "The report is ready.",
  );
});
