import type { OrchestrationCommand, OrchestrationReadModel } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { AgentLineageShape } from "./agentLineage.ts";
import type { ValidatedPlacedManager } from "../mcp/toolkits/agents/placedManagerAuthority.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";

/** The queue runs outside the authenticated call. Recheck the home grant and child there. */
export const placedManagerScope = Effect.fnUntraced(function* (
  lineage: AgentLineageShape,
  readModel: OrchestrationReadModel,
  command: OrchestrationCommand,
  { caller, project, answerCommand }: ValidatedPlacedManager,
) {
  const denied = () =>
    new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: "The linked manager cannot act on this thread.",
    });
  const home = readModel.projects.find((p) => p.id === project.id);
  if (
    !home?.assistant ||
    home.deletedAt != null ||
    home.assistant.archivedAt != null ||
    home.assistant.retiredAt != null ||
    home.assistant.scope === "global" ||
    home.assistant.coordinatorThreadId !== project.assistant?.coordinatorThreadId ||
    home.assistant.coordinatorThreadId === caller.id ||
    caller.projectId !== home.id ||
    readModel.threads.some((t) => t.id === caller.id) ||
    !("threadId" in command) ||
    command.threadId === caller.id
  )
    return yield* denied();

  if (command.type === "thread.create") {
    if (
      command.projectId !== home.id ||
      command.createdByThreadId !== caller.id ||
      command.historyImport ||
      command.handoffHold ||
      command.replaceHolds
    )
      return yield* denied();
    return caller;
  }

  const child = readModel.threads.find((t) => t.id === command.threadId);
  if (
    !child ||
    child.projectId !== home.id ||
    child.id === home.assistant.coordinatorThreadId ||
    child.deletedAt != null ||
    child.archivedAt != null ||
    child.pinnedAt != null
  )
    return yield* denied();

  if ((yield* lineage.creatorOf(child.id)) !== caller.id) return yield* denied();

  if (command.type === "thread.turn.start" || command.type === "thread.message.user.append") {
    const source = command.message.source;
    const answer =
      command.type === "thread.message.user.append" && command.commandId === answerCommand;
    if (
      source?.kind !== "agent" ||
      source.threadId !== caller.id ||
      source.replyTo !== (answer ? undefined : caller.id)
    )
      return yield* denied();
  } else {
    const guard = "agentLifecycle" in command ? command.agentLifecycle : undefined;
    if (
      !guard?.oneOffOnly ||
      guard.localCaller?.id !== caller.id ||
      guard.localCaller.createdAt !== caller.createdAt ||
      guard.projectId !== home.id ||
      guard.createdAt !== child.createdAt ||
      (command.type === "thread.activity.append" && command.activity.kind !== "agent-send.dropped")
    )
      return yield* denied();
  }
  return caller;
});
