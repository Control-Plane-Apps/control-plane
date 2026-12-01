import { PROJECT_MARK_IDS, type ProjectMarkId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { AssistantMark } from "./assistant/AssistantMark";
import { ProjectMark } from "./ProjectMark";

function renderMark(title: string, mark?: ProjectMarkId) {
  return renderToStaticMarkup(
    <ProjectMark projectName={title} projectId="project-24" mark={mark} />,
  );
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

  it("retains automatic artwork through renames and honors a saved selection", () => {
    expect(renderMark("Untitled")).toBe(renderMark("Renamed"));
    expect(renderMark("Hometrace")).toBe(renderMark("Project", "arch"));
    expect(renderMark("Hometrace", "moon")).toBe(renderMark("Project", "moon"));
  });
});
