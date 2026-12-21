import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vite-plus/test";

import { claudeAccountHistoryMode } from "./ClaudeAccountHistory.ts";

it("requires a shared, resolvable projects directory for native resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-plan-history-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(join(first, "projects"), { recursive: true });
    await mkdir(second);
    expect(await claudeAccountHistoryMode(first, second)).toBe("handover");
    await mkdir(join(second, "projects"));
    expect(await claudeAccountHistoryMode(first, second)).toBe("handover");
    const alias = join(root, "alias");
    await mkdir(alias);
    await symlink(join(first, "projects"), join(alias, "projects"), "dir");
    expect(await claudeAccountHistoryMode(first, alias)).toBe("nativeResume");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
