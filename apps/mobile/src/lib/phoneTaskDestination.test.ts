import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  canSubmitPhoneDraft,
  existingPhoneTaskThread,
  isPhoneTaskDestination,
} from "./phoneTaskDestination";

const coordinatorThreadId = ThreadId.make("coordinator");
const global = { assistant: { scope: "global" as const, coordinatorThreadId } };
const project = { assistant: { coordinatorThreadId } };

describe("iPhone task destinations", () => {
  it("offers the Assistant and active Projects, including old Projects without a scope", () => {
    expect(isPhoneTaskDestination(global)).toBe(true);
    expect(isPhoneTaskDestination(project)).toBe(true);
    expect(isPhoneTaskDestination({})).toBe(false);
    expect(isPhoneTaskDestination(undefined)).toBe(false);
    expect(
      isPhoneTaskDestination({
        assistant: { coordinatorThreadId, archivedAt: "2026-12-01T00:00:00Z" },
      }),
    ).toBe(false);
    expect(
      isPhoneTaskDestination({
        assistant: { coordinatorThreadId, retiredAt: "2026-12-01T00:00:00Z" },
      }),
    ).toBe(false);
  });
  it("requires an explicit matching active destination before submitting a restored draft", () => {
    const oldStamp = { environmentId: "env", projectId: "legacy" };
    const legacy = { environmentId: "env", id: "legacy" };
    const active = { ...project, environmentId: "env", id: "chosen" };
    const chosen = { environmentId: "env", projectId: "chosen" };
    expect(canSubmitPhoneDraft(legacy, oldStamp)).toBe(false);
    expect(canSubmitPhoneDraft(null, oldStamp)).toBe(false);
    expect(canSubmitPhoneDraft(active, oldStamp)).toBe(false);
    expect(canSubmitPhoneDraft(active, chosen)).toBe(true);
    expect(canSubmitPhoneDraft({ ...active, environmentId: "other" }, chosen)).toBe(false);
    for (const change of [
      { archivedAt: "2026-12-01T00:00:00Z" },
      { retiredAt: "2026-12-01T00:00:00Z" },
    ]) {
      expect(
        canSubmitPhoneDraft({ ...active, assistant: { ...active.assistant, ...change } }, chosen),
      ).toBe(false);
    }
  });
  it("addresses a fresh Assistant prompt to its coordinator and keeps a Project agent creation separate", () => {
    expect(existingPhoneTaskThread(global, false)).toBe(coordinatorThreadId);
    expect(existingPhoneTaskThread(project, false)).toBeUndefined();
    expect(existingPhoneTaskThread(global, true)).toBeUndefined();
  });
});
