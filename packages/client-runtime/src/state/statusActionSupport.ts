import type { AssistantNeedsYouMachine, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { isTransportConnectionErrorMessage } from "../errors/transport.ts";

/** RPC defects can be strings and decoded service failures carry a detail field. */
export function statusActionFailureMessage(
  failure: unknown,
  machineLabel: string,
  rpcHostLabel: string = machineLabel,
): string {
  let message: string | undefined;
  if (typeof failure === "string") message = failure;
  else if (typeof failure === "object" && failure !== null) {
    if ("detail" in failure && typeof failure.detail === "string") message = failure.detail;
    else if ("message" in failure && typeof failure.message === "string") message = failure.message;
  }
  if (message?.includes("Unknown request tag: server.assistantStatusAction")) {
    return `Update Control Plane on ${rpcHostLabel} to use this.`;
  }
  if (isTransportConnectionErrorMessage(message)) return `${rpcHostLabel} isn't reachable.`;
  return (
    message?.trim() ||
    `Could not confirm the update on ${machineLabel}. Refresh the board and try again.`
  );
}

/** On 0.0.106 the rollup omits the sequence when it hydrates a legacy peer's board. */
export function peerSupportsStatusActions(
  machine: AssistantNeedsYouMachine | undefined,
  host: ExecutionEnvironmentDescriptor | undefined,
): boolean | undefined {
  if (machine?.statusActions !== undefined) return machine.statusActions;
  if (
    host?.serverVersion === "0.0.106" &&
    machine?.state === "online" &&
    machine.environmentId !== host.environmentId &&
    machine.snapshotSequence === undefined
  )
    return false;
  return undefined;
}
