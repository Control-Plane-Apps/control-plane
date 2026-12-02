import type { ProjectSource } from "@t3tools/contracts";
import { ProjectMark } from "../ProjectMark";

export function AssistantProjectTag({
  project,
}: {
  project: ProjectSource & { id: string; mark?: string | null | undefined };
}) {
  return (
    <span className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5">
      <ProjectMark project={project} className="size-3.5 shrink-0" />
      <span className="truncate">{project.title}</span>
    </span>
  );
}
