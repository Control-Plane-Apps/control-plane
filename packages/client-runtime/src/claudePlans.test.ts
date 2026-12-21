import { EnvironmentId, ProviderInstanceId, type ClaudePlanState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { optimisticClaudePlan } from "./claudePlans.ts";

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
