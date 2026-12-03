import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { ClaudePlanAssignment } from "./peer.ts";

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
) {
  if (!owner || self !== owner || !peers.length) return;
  const db = new ClaudePlanChoiceStore(join(stateDir, "claude-plan-choices.sqlite"));
  yield* Effect.gen(function* () {
    for (const row of db.assignments(owner)) {
      const assignment = Schema.decodeUnknownSync(ClaudePlanAssignment)({
        instanceId: row.instance,
        role: row.role,
        revision: row.revision,
        identity: row.identity,
      });
      for (const peer of peers) {
        if (peer === self) continue;
        if (
          db.receipt(owner, peer, assignment.instanceId, assignment.role, assignment.revision) ===
            "switched" &&
          db.running(owner, peer, assignment.instanceId, assignment.role, assignment.revision) === 0
        )
          continue;
        const receipt = yield* send(peer, assignment);
        db.acknowledge(
          owner,
          peer,
          assignment.instanceId,
          assignment.role,
          assignment.revision,
          receipt.status,
          receipt.running,
        );
      }
    }
  }).pipe(Effect.ensuring(Effect.sync(() => db.close())));
});
