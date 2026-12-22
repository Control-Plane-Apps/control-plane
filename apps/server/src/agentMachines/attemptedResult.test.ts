import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { AgentMachinesShape } from "./AgentMachines.ts";
import { findAttempt } from "./attemptedResult.ts";
import type { RemoteAgentQueuedSend, RemoteAgentRecord } from "./RemoteAgentStore.ts";

// Newest page first, each holding the messages of its turns.
const pages = [
  [{ id: "newest", turnId: "t9" }],
  [{ id: "lost-reply", turnId: null }],
  [{ id: "before", turnId: "t1" }],
  [{ id: "ancient", turnId: "t0" }],
];

for (const [messageId, found, reads] of [
  ["lost-reply", "arrived", 2],
  // Nothing older than the turn before the attempt can be it.
  ["never-sent", "absent", 3],
] as const)
  it.effect(`looks back through a long history: ${found}`, () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const thread = ((_machine: string, _thread: string, _limit: number, cursor?: string) => {
        seen.push(cursor);
        const index = Number(cursor ?? 0);
        const hasMore = index + 1 < pages.length;
        return Effect.succeed(
          Option.some({
            thread: { projectId: "peer-project", messages: pages[index] },
            page: { hasMore, beforeCursor: hasMore ? String(index + 1) : null },
          }),
        );
      }) as unknown as AgentMachinesShape["thread"];
      const result = yield* findAttempt(
        { thread },
        {
          machineId: "peer",
          threadId: "manager",
          peerProjectId: "peer-project",
        } as RemoteAgentRecord,
        { messageId, baselineTurnId: "t1" } as RemoteAgentQueuedSend,
      );
      expect(result).toBe(found);
      expect(seen).toHaveLength(reads);
    }),
  );
