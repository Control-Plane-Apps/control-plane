import { describe, expect, it } from "vite-plus/test";

import { abbreviateHomePath, projectGroupTitleNeedsUpdate } from "./ProjectSettingsPanel.logic";

describe("projectGroupTitleNeedsUpdate", () => {
  it("updates divergent member titles even when the next title is the derived group label", () => {
    expect(
      projectGroupTitleNeedsUpdate(["local-title", "remote-title"], "Repository name", true),
    ).toBe(true);
  });

  it("skips an untouched blur when the derived label differs from member titles", () => {
    expect(projectGroupTitleNeedsUpdate(["repo-slug", "repo-slug"], "Repository Name", false)).toBe(
      false,
    );
  });

  it("skips an update when every member already has the next title", () => {
    expect(projectGroupTitleNeedsUpdate(["Shared name", "Shared name"], "Shared name", true)).toBe(
      false,
    );
  });
});

describe("abbreviateHomePath", () => {
  it("abbreviates macOS, Linux and Windows home folders", () => {
    expect(abbreviateHomePath("/Users/nick/Code/hometrace")).toBe("~/Code/hometrace");
    expect(abbreviateHomePath("/home/nick/src")).toBe("~/src");
    expect(abbreviateHomePath("/Users/nick")).toBe("~");
    expect(abbreviateHomePath("C:\\Users\\nick\\Code")).toBe("~\\Code");
  });

  it("leaves other paths alone", () => {
    expect(abbreviateHomePath("/opt/work")).toBe("/opt/work");
    expect(abbreviateHomePath("/Users")).toBe("/Users");
  });
});
