import type { ThreadId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type { AgentMachinesShape } from "../../../agentMachines/AgentMachines.ts";
import type { RemoteAgentsShape } from "../../../agentMachines/RemoteAgents.ts";

/** Messages that still wait or run, or why nobody can tell. The reason is written for the sender. */
export type LookupResult = { readonly open: ReadonlySet<string> } | { readonly unknown: string };

/** Asks where `target` works which of `messages` still wait or run there. */
export type InstructionLookup = (
  target: ThreadId,
  messages: ReadonlySet<string>,
) => Effect.Effect<LookupResult>;

// The newest turns hold whatever runs or waits to start. Anything older has ended.
const NEWEST_TURNS = 2;

/** Reports a message as open unless its end, or that it never arrived, is certain. */
export const makeInstructionLookup =
  (
    sql: SqlClient.SqlClient,
    remote: Pick<RemoteAgentsShape, "get">,
    machines: Pick<AgentMachinesShape, "thread"> | undefined,
  ): InstructionLookup =>
  (target, messages) =>
    Effect.gen(function* () {
      const record = Option.getOrNull(yield* remote.get(target));
      if (!record) {
        const [here] = yield* sql`SELECT 1 FROM projection_threads WHERE thread_id=${target}`;
        if (!here) return { unknown: "This agent was not found, so all of them count." };
        // A stored message ends with a record of its own. Only one that was never stored has none.
        const stored = yield* sql<{ id: string; first: number }>`
          SELECT m.message_id AS id, m.message_id GLOB 'cp-agent-message:*' AND EXISTS (
            SELECT 1 FROM projection_turns t WHERE t.thread_id=m.thread_id
              AND t.pending_message_id=m.message_id AND t.state IN ('pending','running')) AS first
          FROM projection_thread_messages m WHERE m.thread_id=${target} AND m.role='user'`;
        // An agent's first message has an id of its own, whoever's claim it was sent under.
        return stored.some(({ first }) => first)
          ? { unknown: "Its first message still runs, so all of them count until it ends." }
          : { open: new Set(stored.map(({ id }) => id)) };
      }
      const { machineLabel: label } = record;
      if (!machines || record.state === "pending" || record.state === "lost" || record.handoff)
        return { unknown: `${label} cannot say which of them still wait or run, so all count.` };
      // Read this side first. A message it no longer holds has reached the machine or never will.
      const open = new Set(record.queuedSends.map((send) => send.messageId));
      if (record.inFlight) open.add(record.inFlight.messageId);
      const answer = yield* Effect.result(machines.thread(record.machineId, target, NEWEST_TURNS));
      if (answer._tag === "Failure")
        return {
          unknown: `${label} did not answer which of them still wait or run, so all count. Try again when it is reachable.`,
        };
      const detail = Option.getOrNull(answer.success);
      if (!detail) return { unknown: `${label} did not find this agent, so all count.` };
      const turns = detail.page?.agentTurns;
      if (!turns)
        return {
          unknown: `${label} is too old to say which of them still wait or run, so all count. Update Control Plane on ${label}.`,
        };
      const { session, latestTurn } = detail.thread;
      const busy =
        session?.status === "starting" ||
        session?.status === "running" ||
        latestTurn?.state === "running";
      for (const { id } of detail.thread.messages) {
        if (!messages.has(id)) continue;
        const own = turns.filter((turn) => turn.requestId === id);
        // An interrupted turn can go on in a newer one.
        const ended = own.every(
          ({ state }) => state !== "running" && !(busy && state === "interrupted"),
        );
        if (!own.length || !ended) open.add(id);
      }
      return { open };
    }).pipe(
      Effect.catch(() =>
        Effect.succeed({
          unknown: "It could not be checked which of them still wait or run, so all count.",
        }),
      ),
    );
