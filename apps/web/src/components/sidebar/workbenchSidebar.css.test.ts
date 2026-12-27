// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const workbenchSidebarCss = NodeFS.readFileSync(
  new URL("./workbenchSidebar.css", import.meta.url),
  "utf8",
);

function readRuleBlock(css: string, selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`));
  expect(match, `expected CSS rule for ${selector}`).not.toBeNull();
  return match![1]!;
}

describe("workbenchSidebar.css worker card dot alignment", () => {
  it("subtracts the worker card padding from the inherited row right inset", () => {
    const cardRule = readRuleBlock(workbenchSidebarCss, ".workbench-sidebar-worker-card");
    const workerRowRule = readRuleBlock(
      workbenchSidebarCss,
      '.workbench-sidebar-worker-card [data-testid="sidebar-row-slim"]',
    );

    expect(cardRule).not.toMatch(/--sidebar-row-content-inset\s*:/);
    expect(cardRule).toMatch(/--worker-card-pad\s*:\s*3px\s*;/);
    expect(cardRule).toMatch(/padding\s*:\s*var\(--worker-card-pad\)\s*;/);
    expect(workerRowRule).toMatch(
      /padding-right\s*:\s*max\(\s*0px\s*,\s*calc\(\s*var\(--sidebar-row-content-inset\)\s*-\s*var\(--worker-card-pad\)\s*\)\s*\)\s*;/,
    );
  });
});
