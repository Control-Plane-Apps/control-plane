import { assert } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { clearAssistantRuntime, setAssistantRuntime } from "../assistantRuntime.ts";
import { NON_CLAUDE_DESIGN_INSTRUCTIONS } from "../RuntimeInstructions.ts";

export const useProjectRole = (threadId: ThreadId, role: "coordinator" | "agent") =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const instructions = `Project role: ${role}`;
      setAssistantRuntime(threadId, {
        roleKey: role,
        inline: instructions,
        pointer: instructions,
        agents: true,
      });
    }),
    () => Effect.sync(() => clearAssistantRuntime(threadId)),
  );

export function assertDesignHandoff(payload: string | undefined, role: "coordinator" | "agent") {
  assert.include(payload, `Project role: ${role}`);
  assert.include(payload, NON_CLAUDE_DESIGN_INSTRUCTIONS);
}
