import { useState } from "react";
import { GitBranchIcon } from "lucide-react";
import { AssistantMark } from "../assistant/AssistantMark";
import { ProjectMark } from "../ProjectMark";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Panel, listRowClassName } from "../ui/panel";
import { StatusPill } from "../ui/status-pill";

const projects = [
  { id: "hometrace", name: "Hometrace", status: "Needs you" },
  { id: "control-plane", name: "Control Plane", status: "Working" },
  { id: "lucive", name: "Lucive", status: "Failed" },
  { id: "site", name: "Site", status: "Queued" },
] as const;

export function ThemeComponentPreview() {
  const [needsYouOnly, setNeedsYouOnly] = useState(false);

  return (
    <Panel className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-sm font-semibold">
          <AssistantMark className="size-5" />
          Assistant
        </span>
        <div role="group" aria-label="Filter preview projects" className="flex gap-1.5">
          <Button
            aria-pressed={!needsYouOnly}
            onClick={() => setNeedsYouOnly(false)}
            variant={needsYouOnly ? "outline" : "default"}
          >
            All projects
          </Button>
          <Button
            aria-pressed={needsYouOnly}
            onClick={() => setNeedsYouOnly(true)}
            variant={needsYouOnly ? "default" : "outline"}
          >
            Needs you
          </Button>
        </div>
      </div>
      <ul className="grid gap-px">
        {projects
          .filter((project) => !needsYouOnly || project.status === "Needs you")
          .map((project) => (
            <li key={project.name} className={listRowClassName}>
              <ProjectMark projectName={project.name} projectId={project.id} className="size-5" />
              <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
              {project.name === "Control Plane" && (
                <Badge className="font-mono" variant="secondary">
                  <GitBranchIcon />
                  main
                </Badge>
              )}
              <StatusPill status={project.status} />
            </li>
          ))}
      </ul>
      <div aria-label="Project marks" className="flex flex-wrap gap-5 border-t border-border pt-3">
        {[
          ...projects,
          { id: "assistant", name: "Assistant" },
          { id: "field-notes", name: "Field Notes" },
        ].map(({ id, name }) => (
          <figure key={name} className="flex flex-col items-center gap-1">
            {name === "Assistant" ? (
              <AssistantMark className="size-10" />
            ) : (
              <ProjectMark projectName={name} projectId={id} className="size-10" />
            )}
            <figcaption className="text-(length:--fs-secondary) text-muted-foreground">
              {name}
            </figcaption>
          </figure>
        ))}
      </div>
    </Panel>
  );
}
