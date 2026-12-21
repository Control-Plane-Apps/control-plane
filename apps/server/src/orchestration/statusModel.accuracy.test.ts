import type { ProjectStatus } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import { acceptsEvidence, validatedChanges, type Evidence } from "./statusModel.ts";

const row: ProjectStatus = {
  id: "feature",
  title: "Calendar links",
  summary: "Checking links.",
  updatedAt: "2026-01-01T10:00:00Z",
  kind: "in-progress",
  state: "working",
  nextDeploy: true,
  outcomes: [
    { label: "Work offline", complete: true },
    { label: "Tested", complete: false },
    { label: "In the build", complete: false },
  ],
};
const report = (text: string, minute = 3): Evidence => ({
  ids: [row.id],
  from: "Agent",
  at: `2026-01-01T10:0${minute}:00Z`,
  text,
});
const build = report(
  "Calendar links passed all tests and are included in the build. Work is complete.",
);
const done = {
  id: row.id,
  title: row.title,
  summary: "In the build.",
  update: "Work is complete.",
  statusKind: "done" as const,
  outcomes: row.outcomes!.map((o) => ({ ...o, complete: true })),
};

describe("status evidence", () => {
  it("recovers an omitted completion both alone and after a resolved blocker", () => {
    const burst = [
      report("Checks failed. Work is blocked.", 1),
      report("The issue was fixed and checks restarted.", 2),
      report("Calendar links passed all tests and are now in the build. All work is complete."),
    ];
    for (const events of [
      [build],
      burst,
      burst.toReversed(),
      [report("ready Calendar links passed tests. Included in this build. Work completed.")],
    ]) {
      const changes = validatedChanges([row], events, []);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ id: row.id, statusKind: "done", outcomes: done.outcomes });
      expect(changes[0]?.update).toContain("in the build");
    }
  });
  it("never invents a release from inclusion, even when a sibling shipped", () => {
    for (const update of [
      "The completed work is available to users.",
      "The change is in the build, so it's ready to use.",
      "Released to everyone.",
      "The feature is now live.",
    ]) {
      const changes = validatedChanges(
        [row],
        [build, { ...report("The guide was released."), ids: ["help"] }],
        [{ ...done, update }],
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.update).toBe("Tests passed and the change is in the build.");
      expect(changes[0]?.outcomes).toEqual(done.outcomes);
    }
    const release = { ...done, summary: "Released to users." };
    const releaseRow = {
      ...row,
      nextDeploy: false,
      outcomes: [{ label: "Released", complete: false }],
    };
    expect(
      validatedChanges(
        [releaseRow],
        [build],
        [{ ...done, outcomes: [{ label: "Released", complete: true }] }],
      ),
    ).toEqual([]);
    expect(validatedChanges([row], [report("Calendar links were released.")], [release])).toEqual([
      release,
    ]);
    expect(
      validatedChanges([row], [report("Calendar links were not released.")], [release]),
    ).toEqual([]);
  });
  it("requires affirmative, current, complete and row-specific evidence", () => {
    expect(acceptsEvidence(row.id, row.updatedAt, [report("Agent turn completed.")])).toBe(false);
    for (const events of [
      [report("Agent turn completed.")],
      [{ ...build, turnOnly: true }],
      [report("Calendar links passed tests. Packaging is underway.")],
      [report("Calendar links passed tests and are in the build. Work is not complete.")],
      [build, report("A blocker remains.", 4)],
      [{ ...build, at: row.updatedAt }],
      [{ ...build, ids: ["help"] }],
      [{ ...build, ids: ["feature", "help"] }],
    ]) {
      expect(validatedChanges([row], events, [])).toEqual([]);
    }
    expect(
      validatedChanges(
        [{ ...row, outcomes: row.outcomes!.map((o) => ({ ...o, complete: false })) }],
        [build],
        [],
      ),
    ).toEqual([]);
    expect(
      validatedChanges(
        [row],
        [report("Result from agent worker: finished\n\nAgent turn completed.")],
        [done],
      ),
    ).toEqual([]);
    expect(
      validatedChanges(
        [row],
        [
          { ...report("Calendar links open completed"), turnOnly: true },
          { ...report("Tests passed."), ids: ["help"] },
        ],
        [done],
      ),
    ).toEqual([]);
  });
});
