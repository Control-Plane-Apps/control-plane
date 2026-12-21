import { EnvironmentId, ProviderInstanceId, type ClaudePlanState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import {
  claudePlanFollowUpInput,
  claudePlanSelectedAccountId,
  claudePlanSwitchInput,
  optimisticClaudePlan,
} from "./claudePlans.ts";

it("optimistically changes only the selected role at the displayed revision", () => {
  const state: ClaudePlanState = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    ownerEnvironmentId: EnvironmentId.make("home"),
    accounts: [],
    assistant: { accountId: "personal", revision: 3 },
    projects: { accountId: "personal", revision: 4 },
    machines: [],
  };
  const input = {
    instanceId: state.instanceId,
    accountId: "work",
    role: "projects" as const,
    expectedRevision: 4,
  };
  const next = optimisticClaudePlan(state, input);
  expect(next.assistant).toBe(state.assistant);
  expect(next.projects).toEqual({ accountId: "work", revision: 5 });
  expect(optimisticClaudePlan(next, input)).toBe(next);
});

it("plans one global switch: a single write on a current owner, an Assistant follow-up on an older one", () => {
  const split: ClaudePlanState = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    ownerEnvironmentId: EnvironmentId.make("home"),
    accounts: [],
    assistant: { accountId: "personal", revision: 3 },
    projects: { accountId: "work", revision: 4 },
    machines: [],
  };
  expect(claudePlanSelectedAccountId(split)).toBe("work");
  const first = claudePlanSwitchInput(split, "studio");
  expect(first).toEqual({
    instanceId: split.instanceId,
    role: "projects",
    accountId: "studio",
    expectedRevision: 4,
  });
  // A current owner mirrors the choice: nothing more to send.
  const mirrored = optimisticClaudePlan(split, first!, true);
  expect(mirrored.assistant).toEqual({ accountId: "studio", revision: 5 });
  expect(claudePlanFollowUpInput(mirrored, "studio")).toBeNull();
  expect(claudePlanSwitchInput(mirrored, "studio")).toBeNull();
  // An older owner switched Projects only, so the Assistant follows.
  const older = optimisticClaudePlan(split, first!);
  expect(claudePlanFollowUpInput(older, "studio")).toEqual({
    instanceId: split.instanceId,
    role: "assistant",
    accountId: "studio",
    expectedRevision: 3,
  });
});
