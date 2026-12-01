import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  isProposedTask,
  projectSourceLabel,
  type ProjectSource,
  type Task,
} from "@t3tools/contracts";

export function workingOnHandoffs(
  tasks: ReadonlyArray<Task>,
  taskEnvironmentId: EnvironmentId | null,
  projects: ReadonlyArray<ProjectSource & { environmentId: EnvironmentId }>,
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "title" | "environmentId">>,
) {
  return tasks.flatMap((task) => {
    const { handoff } = task;
    if (handoff === undefined || task.status !== "todo" || isProposedTask(task)) return [];
    const environmentId = handoff.machine
      ? EnvironmentId.make(handoff.machine.id)
      : taskEnvironmentId;
    if (environmentId === null) return [];
    const project = projects.find(
      (p) =>
        p.environmentId === environmentId && p.assistant?.coordinatorThreadId === handoff.threadId,
    );
    const thread = threads.find(
      (t) => t.environmentId === environmentId && t.id === handoff.threadId,
    );
    const owner = project
      ? projectSourceLabel(project, "coordinator")
      : (thread?.title ?? (handoff.kind === "agent" ? "Agent" : "Coordinator"));
    return [
      {
        key: `task:${task.id}`,
        title: task.title,
        detail: handoff.machine?.label ? `${owner} · ${handoff.machine.label}` : owner,
        threadRef: scopeThreadRef(environmentId, handoff.threadId),
        tone: "working" as const,
        askId: null,
      },
    ];
  });
}
