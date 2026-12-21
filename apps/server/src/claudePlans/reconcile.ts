import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { ClaudePlanAssignment } from "./peer.ts";

const decodeAssignment = Schema.decodeUnknownEffect(ClaudePlanAssignment);
const encodeJsonKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const reconcileClaudePlans = Effect.fn("reconcileClaudePlans")(function* (
  stateDir: string,
  self: string,
  owner: string | undefined,
  peers: readonly string[],
  send: (
    peer: string,
    assignment: ClaudePlanAssignment,
  ) => Effect.Effect<{
    readonly status: "switched" | "needsSignIn" | "waiting" | "updateRequired";
    readonly running: number | null;
  }>,
  inFlight = new Set<string>(),
) {
  if (!owner || self !== owner || !peers.length) return;
  const path = yield* Path.Path;
  const db = new ClaudePlanChoiceStore(path.join(stateDir, "claude-plan-choices.sqlite"));
  yield* Effect.gen(function* () {
    db.converge(owner);
    yield* Effect.forEach(
      // Both legacy role rows carry the global choice; older peers need each one.
      db.assignments(owner),
      (row) =>
        Effect.gen(function* () {
          const assignment = yield* decodeAssignment({
            instanceId: row.instance,
            role: row.role,
            revision: row.revision,
            identity: row.identity,
          }).pipe(Effect.orDie);
          yield* Effect.forEach(
            peers,
            (peer) =>
              Effect.gen(function* () {
                if (peer === self) return;
                if (
                  db.receipt(
                    owner,
                    peer,
                    assignment.instanceId,
                    assignment.role,
                    assignment.revision,
                  ) === "switched" &&
                  db.running(
                    owner,
                    peer,
                    assignment.instanceId,
                    assignment.role,
                    assignment.revision,
                  ) === 0
                )
                  return;
                const key = encodeJsonKey([owner, peer, assignment]);
                if (inFlight.has(key)) return;
                inFlight.add(key);
                yield* send(peer, assignment).pipe(
                  Effect.tap((receipt) =>
                    Effect.sync(() =>
                      db.acknowledge(
                        owner,
                        peer,
                        assignment.instanceId,
                        assignment.role,
                        assignment.revision,
                        receipt.status,
                        receipt.running,
                      ),
                    ),
                  ),
                  Effect.ensuring(Effect.sync(() => inFlight.delete(key))),
                );
              }),
            { concurrency: "unbounded", discard: true },
          );
        }),
      { concurrency: "unbounded", discard: true },
    );
  }).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
