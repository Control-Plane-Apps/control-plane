import { PROJECT_MARK_IDS, ThreadId, type ProjectMarkId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { AssistantMark } from "./assistant/AssistantMark";
import { ProjectMark } from "./ProjectMark";

function renderMark(title: string, mark?: ProjectMarkId) {
  return renderToStaticMarkup(<ProjectMark project={{ id: "project-24", title, mark }} />);
}

describe("ProjectMark", () => {
  it("renders twenty distinct marks using the document filter", () => {
    const artwork = PROJECT_MARK_IDS.map((mark) => renderMark("Project", mark));
    expect(new Set(artwork).size).toBe(20);
    for (const svg of [...artwork, renderToStaticMarkup(<AssistantMark />)]) {
      expect(svg).toContain('filter="url(#cp-rough-s)"');
      expect(svg).not.toContain("<defs>");
    }
  });

  it("renders the synced mark or its named fallback on a project with legacy artwork", () => {
    const remoteProject = {
      id: "project-24",
      title: "Hometrace",
      projectIcon: { kind: "lucide", name: "chevron-up", color: "purple" },
      faviconPath: "legacy.svg",
    };
    expect(renderToStaticMarkup(<ProjectMark project={remoteProject} />)).toBe(
      renderMark("Project", "arch"),
    );
    expect(renderToStaticMarkup(<ProjectMark project={{ ...remoteProject, mark: "leaf" }} />)).toBe(
      renderMark("Project", "leaf"),
    );
  });

  it("uses the sidebar Assistant mark for a global source before legacy or synced artwork", () => {
    const project = {
      id: "work-hub",
      title: "Work hub",
      assistant: { scope: "global" as const, coordinatorThreadId: ThreadId.make("home") },
      mark: "trio" as const,
      projectIcon: { kind: "emoji" as const, emoji: "🟢" },
    };
    const assistant = renderToStaticMarkup(<AssistantMark />);
    expect(renderToStaticMarkup(<ProjectMark project={project} />)).toBe(assistant);
    expect(renderToStaticMarkup(<ProjectMark project={{ ...project, assistant: null }} />)).toBe(
      renderMark("Project", "trio"),
    );
  });

  it("retains automatic artwork through renames and honors a saved selection", () => {
    expect(renderMark("Untitled")).toBe(renderMark("Renamed"));
    expect(renderMark("Hometrace")).toBe(renderMark("Project", "arch"));
    expect(renderMark("Hometrace", "moon")).toBe(renderMark("Project", "moon"));
  });
});
