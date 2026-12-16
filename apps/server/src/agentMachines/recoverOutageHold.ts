import type { AgentWorkspaceProbe, RemoteAgentRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";

import type { AgentMachinesShape } from "./AgentMachines.ts";
import type { RemoteAgentStoreShape } from "./RemoteAgentStore.ts";

export const observedWorkspaceRoot = (probe: AgentWorkspaceProbe | null) =>
  probe?.root ?? probe?.position?.root ?? probe?.workspace?.root ?? null;

const originalRoot = (record: RemoteAgentRecord) =>
  record.workspaceRoot ?? record.workspacePosition?.root ?? record.workspaceCheckpoint?.root;

/**
 * Called under the agent lock. The outage wait id (also used by 0.0.107)
 * has a decimal epoch suffix. Checkpoint holds use ISO timestamps and
 * handoff recovery rotates to an opaque ID; those remain manual.
 */
export const recoverOutageHold = Effect.fn("recoverOutageHold")(function* (
  machines: AgentMachinesShape,
  store: RemoteAgentStoreShape,
  record: RemoteAgentRecord,
) {
  const { waitId } = record;
  const prefix = record.threadId + ":";
  const root = originalRoot(record);
  if (
    record.preservedMoveWaitId === waitId ||
    !waitId?.startsWith(prefix) ||
    !/^\d+$/.test(waitId.slice(prefix.length)) ||
    !root ||
    record.state !== "open" ||
    record.stoppingAt ||
    record.handoff
  )
    return record;

  // Refresh the machine identity. The peer verifies the Project and its live
  // thread before resolving this root, including while the turn awaits input.
  const probe = yield* machines
    .workspace(record.machineId, record.peerProjectId, record.threadId, true)
    .pipe(Effect.orElseSucceed(() => null));
  if (observedWorkspaceRoot(probe) !== root) return record;
  return Option.getOrNull(
    yield* store.update(record.threadId, (current) => {
      if (
        current.state !== "open" ||
        current.waitId !== waitId ||
        current.preservedMoveWaitId === waitId ||
        current.handoff ||
        current.stoppingAt ||
        current.machineId !== record.machineId ||
        current.peerProjectId !== record.peerProjectId ||
        current.homeProjectId !== record.homeProjectId ||
        originalRoot(current) !== root
      )
        return current;
      const reachable = Struct.omit(current, ["unreachableSince"]);
      return { ...reachable, waitId: null, lastResumedWaitId: waitId };
    }),
  );
});
