import type { AuthEnvironmentScope, ClientOrchestrationCommand } from "@t3tools/contracts";
import {
  isLinkTokenScopes,
  linkSubjectHolder,
  LINK_HOLDER_ID_PATTERN,
} from "../agentMachines/linkToken.ts";

// The home stores this timestamp as part of the immutable placement identity
// before dispatch. A destination clock reading would identify a different thread.
export function linkedCreationTime(
  endpoint: string,
  principal: { method: string; subject: string; scopes: Iterable<AuthEnvironmentScope> },
  command: ClientOrchestrationCommand,
) {
  if (
    (endpoint !== "dispatch" &&
      endpoint !== "remoteManagerCreate" &&
      endpoint !== "admittedAgentLaunch") ||
    command.type !== "thread.create" ||
    command.historyImport ||
    command.handoffHold ||
    command.replaceHolds ||
    command.createdByThreadId !== undefined ||
    !/^cp-agent-create:[^:]+:.+$/.test(command.commandId) ||
    principal.method !== "bearer-access-token" ||
    !isLinkTokenScopes([...principal.scopes]) ||
    !LINK_HOLDER_ID_PATTERN.test(linkSubjectHolder(principal.subject) ?? "")
  )
    return undefined;
  return command.createdAt;
}
