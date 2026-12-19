import {
  selectAssistantDecisions,
  type AssistantAskCard,
} from "@t3tools/client-runtime/state/assistant-home";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProjectStatusId,
  ThreadId,
  statusDecisionButtonReplyText,
  type AssistantNeedsYouEntry,
  type AssistantStatusBoard,
  type ProjectStatus,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  anchorAskCards,
  assistantGreeting,
  latestAssistantBrief,
  needsYouAnswerLabel,
  needsYouKey,
  assistantOverviewVisible,
  isAssistantPending,
  pendingAssistantDecisionCount,
  pickAssistantEnvironment,
  withoutAnsweredMessages,
  summaryUnreachableLabels,
  withoutAskActivities,
} from "./assistantScreen.logic";

const status = { id: "payments-retry", title: "Payments retry" };
const decision = {
  recommendation: "Retry declined cards 3 times over 5 days.",
  openedAt: "2026-11-13T09:00:00.000Z",
};

describe("needsYouAnswerLabel", () => {
  it("labels the short answer as an action, else the generic label", () => {
    expect(needsYouAnswerLabel({ answer: "Retry 3 times" })).toBe("Retry 3 times");
    expect(needsYouAnswerLabel({})).toBe("Go with recommendation");
  });
});

describe("Needs You reply text", () => {
  it.each([
    ["Browser paired", "Browser paired"],
    [undefined, "Go with recommendation"],
  ] as const)(
    "sends exactly the displayed answer with its versioned header",
    (answer, expected) => {
      const choice = { ...decision, answer };
      const label = needsYouAnswerLabel(choice);
      expect(statusDecisionButtonReplyText(status, choice, label)).toBe(
        `Re: Payments retry [status:payments-retry@${Date.parse(choice.openedAt)}]\n\n${expected}`,
      );
    },
  );

  it("keys one version of one question", () => {
    expect(needsYouKey(status, decision)).toBe(`payments-retry@${Date.parse(decision.openedAt)}`);
  });
});

describe("pendingAssistantDecisionCount", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const projA = ProjectId.make("proj-a");
  const projB = ProjectId.make("proj-b");
  const coordA = ThreadId.make("coord-a");
  const coordB = ThreadId.make("coord-b");

  const keyOf = (entry: Pick<AssistantNeedsYouEntry, "environmentId" | "projectId" | "status">) =>
    JSON.stringify([
      entry.environmentId,
      entry.projectId,
      entry.status.id,
      entry.status.decision.openedAt,
    ]);

  const makeDecideStatus = (
    id: string,
    openedAt = "2026-12-19T10:00:00.000Z",
    answeredAt?: string,
  ): ProjectStatus => ({
    id: ProjectStatusId.make(id),
    title: `Decision ${id}`,
    summary: "Needs a call",
    state: "needs-you",
    kind: "decide",
    updatedAt: IsoDateTime.make(openedAt),
    decision: {
      question: `Ship ${id}?`,
      recommendation: "Go ahead",
      openedAt: IsoDateTime.make(openedAt),
      ...(answeredAt !== undefined ? { answeredAt: IsoDateTime.make(answeredAt) } : {}),
    },
  });

  const makeMoveStatus = (id: string): ProjectStatus => ({
    id: ProjectStatusId.make(id),
    title: `Move ${id}`,
    summary: "Waiting on user action",
    state: "needs-you",
    kind: "your-move",
    updatedAt: IsoDateTime.make("2026-12-19T10:00:00.000Z"),
  });

  const makeWorkingStatus = (id: string): ProjectStatus => ({
    id: ProjectStatusId.make(id),
    title: `Working ${id}`,
    summary: "In flight",
    state: "working",
    kind: "in-progress",
    updatedAt: IsoDateTime.make("2026-12-19T10:00:00.000Z"),
  });

  const makeBoard = (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    coordinatorThreadId: ThreadId,
    statuses: ReadonlyArray<ProjectStatus>,
  ): AssistantStatusBoard => ({
    environmentId,
    machineLabel: "Mac mini",
    projectId,
    projectTitle: String(projectId),
    coordinatorThreadId,
    stale: false,
    statuses: [...statuses],
  });

  function count(boards: AssistantStatusBoard[], sentKeys = new Set<string>()) {
    return pendingAssistantDecisionCount({
      boards,
      decisions: selectAssistantDecisions(boards),
      sentKeys,
      keyOf,
    });
  }

  it("counts only open decisions across projects, excluding moves and answered rows", () => {
    const closed = makeDecideStatus(
      "closed",
      "2026-12-19T09:00:00.000Z",
      "2026-12-19T09:05:00.000Z",
    );
    const first = makeBoard(envA, projA, coordA, [
      makeWorkingStatus("w"),
      makeMoveStatus("m"),
      closed,
    ]);
    expect(count([])).toBe(0);
    expect(count([first])).toBe(0);
    expect(
      count([
        first,
        makeBoard(envB, projB, coordB, [makeDecideStatus("d1"), makeDecideStatus("d2")]),
        makeBoard(envB, projA, coordA, [makeDecideStatus("d1")]),
      ]),
    ).toBe(3);
  });

  it("drops sent answers immediately and keeps reopened decisions and matching ids elsewhere", () => {
    const first = makeBoard(envA, projA, coordA, [makeDecideStatus("d1")]);
    const second = makeBoard(envB, projB, coordB, [makeDecideStatus("d1")]);
    const sent = new Set(selectAssistantDecisions([first]).map(keyOf));
    expect(count([first, second], sent)).toBe(1);
    expect(count([first], sent)).toBe(0);
    expect(count([second], sent)).toBe(1);
    const reopened = makeBoard(envA, projA, coordA, [
      makeDecideStatus("d1", "2026-12-19T11:00:00.000Z"),
    ]);
    expect(count([reopened, second], sent)).toBe(2);
  });
});

describe("latestAssistantBrief", () => {
  const projectId = "assistant-project";
  const prompt = (id: string) => ({
    id,
    role: "user",
    text: "Write my morning brief.",
    createdAt: "2026-11-13T07:00:00.000Z",
  });

  it("reads the first line of the reply to the newest brief prompt", () => {
    const brief = latestAssistantBrief(
      [
        prompt(`cp-schedule:${projectId}:morning-brief:2026-11-12T07:00:00.000Z`),
        { id: "a1", role: "assistant", text: "Old brief", createdAt: "2026-11-12T07:01:00.000Z" },
        { id: "u1", role: "user", text: "Thanks", createdAt: "2026-11-12T08:00:00.000Z" },
        prompt(`cp-schedule:${projectId}:morning-brief:2026-11-13T07:00:00.000Z`),
        {
          id: "a2",
          role: "assistant",
          text: "\n2 calls for you, Expo merged, 4 tasks today\n- Payments retry needs you",
          createdAt: "2026-11-13T07:02:00.000Z",
        },
      ],
      projectId,
    );
    expect(brief).toEqual({
      messageId: "a2",
      firstLine: "2 calls for you, Expo merged, 4 tasks today",
      text: "2 calls for you, Expo merged, 4 tasks today\n- Payments retry needs you",
      createdAt: "2026-11-13T07:02:00.000Z",
    });
  });

  it("ignores other schedules and other Projects", () => {
    expect(
      latestAssistantBrief(
        [
          prompt(`cp-schedule:${projectId}:check-in:2026-11-13T09:00:00.000Z`),
          prompt(`cp-schedule:other:morning-brief:2026-11-13T07:00:00.000Z`),
          { id: "a1", role: "assistant", text: "Nothing new.", createdAt: "x" },
        ],
        projectId,
      ),
    ).toBeNull();
  });

  it("is null while the newest brief has no reply yet", () => {
    expect(
      latestAssistantBrief(
        [prompt(`cp-schedule:${projectId}:morning-brief:2026-11-13T07:00:00.000Z`)],
        projectId,
      ),
    ).toBeNull();
  });
});

describe("anchorAskCards", () => {
  const card = (askId: string, createdAt: string) =>
    ({ askId, createdAt, targets: [], answeredCount: 0 }) as unknown as AssistantAskCard;
  const feed = [
    { id: "u1", type: "message", createdAt: "2026-11-13T09:00:00Z", message: { role: "user" } },
    {
      id: "a1",
      type: "message",
      createdAt: "2026-11-13T09:00:30Z",
      message: { role: "assistant" },
    },
    { id: "w1", type: "activity-group", createdAt: "2026-11-13T09:05:00Z" },
  ];

  it("puts a card under the first assistant reply at or after the ask", () => {
    const anchored = anchorAskCards(feed, [card("ask1", "2026-11-13T09:00:10Z")]);
    expect(anchored.get("a1")?.map((entry) => entry.askId)).toEqual(["ask1"]);
  });

  it("puts a card with no reply yet under the latest reply, never an activity row", () => {
    const anchored = anchorAskCards(feed, [card("ask2", "2026-11-13T09:04:00Z")]);
    expect(anchored.get("a1")?.map((entry) => entry.askId)).toEqual(["ask2"]);
  });

  it("anchors nothing in an empty feed", () => {
    expect(anchorAskCards([], [card("ask1", "x")]).size).toBe(0);
  });
});

describe("withoutAnsweredMessages", () => {
  const feed = [
    { id: "m1", type: "message", message: { id: "m1" } },
    { id: "m2", type: "message", message: { id: "cp-push:x" } },
    { id: "g1", type: "activity-group" },
  ];

  it("hides answers shown in a card and keeps identity when nothing is hidden", () => {
    expect(withoutAnsweredMessages(feed, new Set(["cp-push:x"])).map((entry) => entry.id)).toEqual([
      "m1",
      "g1",
    ]);
    expect(withoutAnsweredMessages(feed, new Set())).toBe(feed);
    expect(withoutAnsweredMessages(feed, new Set(["other"]))).toBe(feed);
  });
});

describe("pickAssistantEnvironment", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const assistantProject = {
    id: "p1",
    environmentId: remote,
    assistant: { coordinatorThreadId: "t1", scope: "global" },
  } as unknown as Parameters<typeof pickAssistantEnvironment>[1][number];

  it("prefers the environment that already hosts the Assistant", () => {
    expect(
      pickAssistantEnvironment(
        [
          { environmentId: local, connected: true, supportsAssistants: true },
          { environmentId: remote, connected: true, supportsAssistants: true },
        ],
        [assistantProject],
      ),
    ).toEqual({ environmentId: remote, project: assistantProject });
  });

  it("falls back to the first connected environment with Projects", () => {
    expect(
      pickAssistantEnvironment(
        [
          { environmentId: local, connected: false, supportsAssistants: true },
          { environmentId: remote, connected: true, supportsAssistants: true },
        ],
        [],
      ),
    ).toEqual({ environmentId: remote, project: null });
  });

  it("shows a cached Assistant on first render, before its environment reconnects", () => {
    expect(
      pickAssistantEnvironment(
        [
          { environmentId: local, connected: false, supportsAssistants: false, configKnown: false },
          {
            environmentId: remote,
            connected: false,
            supportsAssistants: false,
            configKnown: false,
          },
        ],
        [assistantProject],
      ),
    ).toEqual({ environmentId: remote, project: assistantProject });
    // Even before the environment list itself has loaded.
    expect(pickAssistantEnvironment([], [assistantProject])).toEqual({
      environmentId: remote,
      project: assistantProject,
    });
  });

  it("is null without a usable environment", () => {
    expect(
      pickAssistantEnvironment(
        [{ environmentId: local, connected: true, supportsAssistants: false }],
        [],
      ),
    ).toBeNull();
  });
});

describe("isAssistantPending", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("holds the row while every environment is still connecting (first render)", () => {
    expect(
      isAssistantPending([
        { environmentId: local, connected: false, supportsAssistants: false, configKnown: false },
      ]),
    ).toBe(true);
    expect(
      isAssistantPending([
        { environmentId: local, connected: true, supportsAssistants: false, configKnown: false },
      ]),
    ).toBe(true);
  });

  it("stops holding once an environment has connected with its config", () => {
    expect(
      isAssistantPending([
        { environmentId: local, connected: true, supportsAssistants: false, configKnown: true },
        { environmentId: remote, connected: false, supportsAssistants: false, configKnown: false },
      ]),
    ).toBe(false);
  });

  it("is false with no environments at all", () => {
    expect(isAssistantPending([])).toBe(false);
  });
});

describe("withoutAskActivities", () => {
  it("drops ask activities, alone or in a group, and empty groups", () => {
    const feed = [
      { id: "x", type: "activity", activity: { id: "ask-act" } },
      { id: "g1", type: "activity-group", activities: [{ id: "ask-act" }, { id: "tool" }] },
      { id: "g2", type: "activity-group", activities: [{ id: "ask-act" }] },
      { id: "m", type: "message" },
    ];
    const kept = withoutAskActivities(feed, new Set(["ask-act"]));
    expect(kept.map((entry) => entry.id)).toEqual(["g1", "m"]);
    expect(kept[0]?.activities?.map((activity) => activity.id)).toEqual(["tool"]);
  });
});

describe("assistantOverviewVisible", () => {
  const ready = { active: true, hasEnvironment: true, detailLoaded: true };
  it("waits for the conversation so launch never shows Today and Tasks before the chat", () => {
    expect(assistantOverviewVisible({ ...ready, detailLoaded: false })).toBe(false);
  });
  it("sits above a loaded conversation", () => {
    expect(assistantOverviewVisible(ready)).toBe(true);
  });
  it("is only on the Assistant", () => {
    expect(assistantOverviewVisible({ ...ready, active: false })).toBe(false);
    expect(assistantOverviewVisible({ ...ready, hasEnvironment: false })).toBe(false);
  });
});

describe("assistantGreeting", () => {
  it("follows the local hour", () => {
    expect(assistantGreeting(6)).toBe("Good morning");
    expect(assistantGreeting(12)).toBe("Good afternoon");
    expect(assistantGreeting(17)).toBe("Good afternoon");
    expect(assistantGreeting(18)).toBe("Good evening");
  });
});

describe("summaryUnreachableLabels", () => {
  const home = EnvironmentId.make("home");
  const peer = EnvironmentId.make("peer");
  const direct = EnvironmentId.make("direct");

  it("lists nothing when every machine answers", () => {
    expect(
      summaryUnreachableLabels({
        homeLabel: "Mac mini",
        homeUnavailable: false,
        live: new Set([home]),
        machines: [{ environmentId: peer, label: "Office-1", state: "online" }],
        boards: [{ environmentId: peer, machineLabel: "Office-1", stale: false }],
      }),
    ).toEqual([]);
  });

  it("names an offline peer and an old board, but not one the phone reaches directly", () => {
    expect(
      summaryUnreachableLabels({
        homeLabel: "Mac mini",
        homeUnavailable: false,
        live: new Set([home, direct]),
        machines: [
          { environmentId: peer, label: "Office-2", state: "offline" },
          { environmentId: direct, label: "MacBook Pro", state: "error" },
        ],
        boards: [
          { environmentId: peer, machineLabel: "Office-2", stale: true },
          { environmentId: direct, machineLabel: "MacBook Pro", stale: true },
        ],
      }),
    ).toEqual(["Office-2", "Office-2"]);
  });

  it("names the Assistant's machine when it can't be reached", () => {
    expect(
      summaryUnreachableLabels({
        homeLabel: "Mac mini",
        homeUnavailable: true,
        live: new Set(),
        machines: [],
        boards: [],
      }),
    ).toEqual(["Mac mini"]);
  });
});
