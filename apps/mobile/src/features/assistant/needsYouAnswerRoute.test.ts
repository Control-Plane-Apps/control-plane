import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AssistantNeedsYouEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { canRelayStatusQuestion, needsYouAnswerRoute } from "./needsYouAnswerRoute";

const openedAt = "2026-12-01T12:00:00.000Z";
const linked = {
  homeId: EnvironmentId.make("home"),
  direct: false,
  environmentId: EnvironmentId.make("linked"),
  projectId: ProjectId.make("project"),
  coordinatorThreadId: ThreadId.make("coordinator"),
  projectTitle: "Site",
  machineLabel: "Studio",
  stale: false,
  status: {
    id: "approval",
    title: "Browser pairing",
    state: "needs-you",
    updatedAt: openedAt,
    summary: "Approval",
    decision: { question: "Is it paired?", recommendation: "Browser paired", openedAt },
  },
} satisfies AssistantNeedsYouEntry & { homeId: EnvironmentId; direct: boolean };

describe("iPhone Needs you answer routing", () => {
  it("forwards the exact button text and source Status version through the home server", () => {
    expect(needsYouAnswerRoute(linked, "Browser paired")).toEqual({
      kind: "linked",
      request: {
        environmentId: "home",
        input: {
          environmentId: "linked",
          projectId: "project",
          coordinatorThreadId: "coordinator",
          statusId: "approval",
          openedAt,
          text: "Browser paired",
        },
      },
    });
  });
  it("keeps the versioned reference in the direct coordinator message", () => {
    const route = needsYouAnswerRoute({ ...linked, direct: true }, "Decline");
    expect(route?.kind).toBe("direct");
    if (route?.kind === "direct") {
      expect(route.text).toContain(`Re: Browser pairing [status:approval@${Date.parse(openedAt)}]`);
      expect(route.text.trimEnd().endsWith("Decline")).toBe(true);
    }
  });
  it("disables sending stale and empty answers by either route", () => {
    for (const direct of [true, false]) {
      expect(needsYouAnswerRoute({ ...linked, direct, stale: true }, "Decline")).toBeNull();
      expect(needsYouAnswerRoute({ ...linked, direct }, " ")).toBeNull();
    }
  });
});

it("offers relay questions only when both the home and online owner advertise support", () => {
  expect(canRelayStatusQuestion(undefined, { state: "online", statusQuestions: true })).toBe(false);
  expect(canRelayStatusQuestion({ assistantStatusQuestions: true }, { state: "online" })).toBe(
    false,
  );
  expect(
    canRelayStatusQuestion(
      { assistantStatusQuestions: false },
      { state: "online", statusQuestions: true },
    ),
  ).toBe(false);
  expect(
    canRelayStatusQuestion(
      { assistantStatusQuestions: true },
      { state: "offline", statusQuestions: true },
    ),
  ).toBe(false);
  expect(
    canRelayStatusQuestion(
      { assistantStatusQuestions: true },
      { state: "online", statusQuestions: true },
    ),
  ).toBe(true);
});
