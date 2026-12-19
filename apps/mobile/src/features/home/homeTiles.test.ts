import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import { buildHomeProjectTiles } from "./homeTiles";

const project = {
  environmentId: "env",
  id: "p1",
  title: "Hometrace",
} as unknown as EnvironmentProject;

function thread(id: string, overrides: Record<string, unknown> = {}): EnvironmentThreadShell {
  return {
    environmentId: "env",
    id,
    session: null,
    latestTurn: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const working = {
  session: { status: "running", activeTurnId: "t" },
  latestTurn: { state: "running" },
};

describe("buildHomeProjectTiles", () => {
  it("shows nothing for an idle Project", () => {
    const [tile] = buildHomeProjectTiles(
      [{ project, projectKey: "k", coordinator: thread("c"), agents: [thread("a")] }],
      {},
    );
    expect(tile).toMatchObject({ working: false, finished: false, running: 0 });
  });

  it("marks a Project finished when a thread completed after its last visit", () => {
    const done = thread("a", {
      latestTurn: { state: "completed", completedAt: "2026-12-18T10:00:00.000Z" },
    });
    const [tile] = buildHomeProjectTiles(
      [{ project, projectKey: "k", coordinator: null, agents: [done] }],
      { "env:a": "2026-12-18T09:00:00.000Z" },
    );
    expect(tile?.finished).toBe(true);
    const [seen] = buildHomeProjectTiles(
      [{ project, projectKey: "k", coordinator: null, agents: [done] }],
      { "env:a": "2026-12-18T11:00:00.000Z" },
    );
    expect(seen?.finished).toBe(false);
  });

  it("prefers working over finished", () => {
    const [tile] = buildHomeProjectTiles(
      [
        {
          project,
          projectKey: "k",
          coordinator: thread("c", working),
          agents: [
            thread("a", {
              latestTurn: { state: "completed", completedAt: "2026-12-18T10:00:00.000Z" },
            }),
          ],
        },
      ],
      { "env:a": "2026-12-18T09:00:00.000Z" },
    );
    expect(tile).toMatchObject({ working: true, finished: false });
  });
});
