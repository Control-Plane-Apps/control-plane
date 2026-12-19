import { describe, expect, it } from "vite-plus/test";

import {
  coordinatorTitleMaxWidth,
  isThreadHeaderBackVisible,
  pendingDecisionCount,
  projectDecisions,
  projectSideMenuCapabilities,
  shouldShowProjectHeaderTitle,
} from "./projectPhoneChrome.logic";

it("limits a Project deck to its current coordinator and preserves linked routing", () => {
  const project = {
    environmentId: "owner",
    id: "project",
    assistant: { coordinatorThreadId: "current" },
  };
  const item = {
    environmentId: "owner",
    projectId: "project",
    coordinatorThreadId: "current",
    homeId: "home",
    direct: false,
  };
  const all = [
    { ...item, environmentId: "other" },
    { ...item, projectId: "other" },
    { ...item, coordinatorThreadId: "old" },
    item,
  ];
  expect(projectDecisions(all, project)).toEqual([item]);
  expect(projectDecisions(all, { ...project, assistant: null })).toEqual([]);
  expect(all).toHaveLength(4);
});

describe("pendingDecisionCount", () => {
  interface Decision {
    readonly key: string;
  }

  const keyOf = (item: Decision) => item.key;

  it("subtracts optimistically sent decision keys", () => {
    const decisions: ReadonlyArray<Decision> = [
      { key: "env-1:proj-1:status-1" },
      { key: "env-1:proj-1:status-2" },
      { key: "env-1:proj-2:status-3" },
    ];
    expect(pendingDecisionCount(decisions, new Set(), keyOf)).toBe(3);
    expect(pendingDecisionCount(decisions, new Set(["env-1:proj-1:status-2"]), keyOf)).toBe(2);
    expect(
      pendingDecisionCount(
        decisions,
        new Set(["env-1:proj-1:status-1", "env-1:proj-1:status-2", "env-1:proj-2:status-3"]),
        keyOf,
      ),
    ).toBe(0);
  });

  it("ignores sent keys that are not in the current decision list", () => {
    expect(pendingDecisionCount([{ key: "a" }], new Set(["b", "c"]), keyOf)).toBe(1);
    expect(pendingDecisionCount([], new Set(["a"]), keyOf)).toBe(0);
  });
});

describe("coordinatorTitleMaxWidth", () => {
  it("reserves 72pt per side when no right status-count cluster is mounted", () => {
    expect(
      coordinatorTitleMaxWidth({
        windowWidth: 393,
        safeAreaHorizontal: 0,
        hasStatusCount: false,
      }),
    ).toBe(249);
  });

  it("reserves 120pt per side when a legacy status-count cluster is mounted", () => {
    expect(
      coordinatorTitleMaxWidth({
        windowWidth: 393,
        safeAreaHorizontal: 0,
        hasStatusCount: true,
      }),
    ).toBe(153);
  });

  it("includes horizontal safe area insets and clamps at zero", () => {
    expect(
      coordinatorTitleMaxWidth({
        windowWidth: 393,
        safeAreaHorizontal: 16,
        hasStatusCount: false,
      }),
    ).toBe(217);
    expect(
      coordinatorTitleMaxWidth({
        windowWidth: 100,
        safeAreaHorizontal: 0,
        hasStatusCount: false,
      }),
    ).toBe(0);
  });
});

describe("isThreadHeaderBackVisible", () => {
  it("hides the back chevron on iPhone Project coordinators, Assistant tab, and split view", () => {
    expect(
      isThreadHeaderBackVisible({
        usesSplitView: false,
        assistantTab: false,
        hasProjectChrome: true,
      }),
    ).toBe(false);
    expect(
      isThreadHeaderBackVisible({
        usesSplitView: false,
        assistantTab: true,
        hasProjectChrome: false,
      }),
    ).toBe(false);
    expect(
      isThreadHeaderBackVisible({
        usesSplitView: true,
        assistantTab: false,
        hasProjectChrome: false,
      }),
    ).toBe(false);
  });

  it("keeps the back chevron on non-coordinator threads such as managers and workers", () => {
    expect(
      isThreadHeaderBackVisible({
        usesSplitView: false,
        assistantTab: false,
        hasProjectChrome: false,
      }),
    ).toBe(true);
  });
});

describe("shouldShowProjectHeaderTitle", () => {
  it("shows the Project favicon header only on iPhone Project coordinator threads", () => {
    expect(
      shouldShowProjectHeaderTitle({
        isPhoneCoordinator: true,
        hasPhoneProject: true,
        hasAssistantScreen: false,
      }),
    ).toBe(true);
  });

  it("keeps the thread title for manager and worker threads", () => {
    expect(
      shouldShowProjectHeaderTitle({
        isPhoneCoordinator: false,
        hasPhoneProject: true,
        hasAssistantScreen: false,
      }),
    ).toBe(false);
  });

  it("yields to AssistantHeaderTitle on the global Assistant screen", () => {
    expect(
      shouldShowProjectHeaderTitle({
        isPhoneCoordinator: true,
        hasPhoneProject: true,
        hasAssistantScreen: true,
      }),
    ).toBe(false);
  });
});

describe("projectSideMenuCapabilities", () => {
  it("gates Summary on projectStatus === true and Schedules on projectSchedules !== undefined", () => {
    expect(projectSideMenuCapabilities(undefined)).toEqual({
      canViewSummary: false,
      canSchedule: false,
    });
    expect(projectSideMenuCapabilities({ projectStatus: false })).toEqual({
      canViewSummary: false,
      canSchedule: false,
    });
    expect(projectSideMenuCapabilities({ projectStatus: true })).toEqual({
      canViewSummary: true,
      canSchedule: false,
    });
    expect(
      projectSideMenuCapabilities({ projectStatus: true, projectSchedules: { maxCount: 10 } }),
    ).toEqual({
      canViewSummary: true,
      canSchedule: true,
    });
  });
});
