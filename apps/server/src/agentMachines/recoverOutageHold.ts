import type { AgentWorkspaceProbe, RemoteAgentRecord } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";

import type { AgentMachinesShape } from "./AgentMachines.ts";
import type { RemoteAgentStoreShape } from "./RemoteAgentStore.ts";
import { resumeBlocker } from "./workspaceResume.ts";

export const observedWorkspaceRoot = (probe: AgentWorkspaceProbe | null) =>
  probe?.root ?? probe?.position?.root ?? probe?.workspace?.root ?? null;

const originalRoot = (record: RemoteAgentRecord) =>
  record.workspaceRoot ?? record.workspacePosition?.root ?? record.workspaceCheckpoint?.root;

/** Which automatic hold `waitId` names, if any. */
export const holdKind = (record: RemoteAgentRecord) => {
  const { waitId } = record;
  const prefix = record.threadId + ":";
  if (!waitId?.startsWith(prefix)) return null;
  const suffix = waitId.slice(prefix.length);
  // Outage holds (also used by 0.0.107) have a decimal epoch suffix.
  if (/^\d+$/.test(suffix)) return "outage" as const;
  // A send that could not verify its resume checkpoint holds with an ISO time.
  if (/^\d{4}-\d{2}-\d{2}T/.test(suffix) && !Number.isNaN(Date.parse(suffix)))
    return "checkpoint" as const;
  return null;
};

/**
 * Called under the agent lock. Clears an automatic hold once the original
 * machine answers for the same thread and workspace: an outage hold when the
 * peer resolves the original root (or, with no root ever recorded, reports the
 * thread idle), a checkpoint hold when the workspace passes the same check as
 * a manual resume. Handoff recovery rotates to an opaque ID and stays manual.
 */
export const recoverOutageHold = Effect.fn("recoverOutageHold")(function* (
  machines: Pick<AgentMachinesShape, "workspace">,
  store: RemoteAgentStoreShape,
  record: RemoteAgentRecord,
) {
  const { waitId } = record;
  const kind = holdKind(record);
  if (
    !kind ||
    !waitId ||
    record.preservedMoveWaitId === waitId ||
    record.state !== "open" ||
    record.stoppingAt ||
    record.handoff ||
    (kind === "checkpoint" && record.inFlight !== null)
  )
    return record;
  const root = originalRoot(record);

  // Refresh the machine identity. The peer verifies the Project and its live
  // thread before resolving this root, including while the turn awaits input.
  const probe = yield* machines
    .workspace(
      record.machineId,
      record.peerProjectId,
      record.threadId,
      true,
      kind === "checkpoint" && record.workspaceCheckpoint?.digest !== undefined,
    )
    .pipe(Effect.orElseSucceed(() => null));
  const observed = observedWorkspaceRoot(probe);
  if (
    !probe ||
    !observed ||
    (kind === "outage" && (root ? observed !== root : !probe.idle)) ||
    (kind === "checkpoint" && resumeBlocker(record.workspaceCheckpoint, probe) !== null)
  )
    return record;
  const availableSince = DateTime.formatIso(yield* DateTime.now);
  return Option.getOrNull(
    yield* store.update(record.threadId, (current) => {
      if (
        current.state !== "open" ||
        current.waitId !== waitId ||
        current.preservedMoveWaitId === waitId ||
        current.handoff ||
        current.stoppingAt ||
        (kind === "checkpoint" && current.inFlight !== null) ||
        current.machineId !== record.machineId ||
        current.peerProjectId !== record.peerProjectId ||
        current.homeProjectId !== record.homeProjectId ||
        originalRoot(current) !== root
      )
        return current;
      const reachable = Struct.omit(current, ["unreachableSince"]);
      return {
        ...reachable,
        ...(root ? {} : { workspaceRoot: observed }),
        ...(kind === "checkpoint" ? { resumeCheckpoint: current.workspaceCheckpoint ?? null } : {}),
        waitId: null,
        lastResumedWaitId: waitId,
        availableSince,
      };
    }),
  );
});
