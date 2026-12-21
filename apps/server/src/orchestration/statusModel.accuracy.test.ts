import { ThreadId, type ProjectStatus } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  acceptsEvidence,
  affectedRows,
  parseChanges,
  statusWrite,
  validatedChanges,
  type Evidence,
} from "./statusModel.ts";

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
    // Release alone cannot attest to the remaining tests and build.
    expect(validatedChanges([row], [report("Calendar links were released.")], [release])).toEqual(
      [],
    );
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

describe("proposals are not evidence", () => {
  const unsafe = {
    ...done,
    title: "Customers can now use it",
    summary: "Already merged and available.",
    update: "Everyone has it. The rollout is over.",
    waitingOn: "Customers can now use it",
  };
  const advancing = { ...unsafe, statusKind: "in-progress" as const };
  it("rejects proposed completion and unsupported text, even when stage stays active", () => {
    for (const text of [
      "Checks failed. Work is blocked.",
      "Calendar links have not been merged.",
      "Calendar links were never released.",
      "Calendar links weren't shipped.",
      "Calendar links may have been deployed to production.",
      "Calendar links will be merged if tests pass.",
      "Calendar links were released?",
      "Calendar links were merged last year.",
      "The previous version was released. Calendar links are still testing.",
      "Calendar links v1 was released. This change is still testing.",
      "Calendar links were released. The change was reverted.",
      "Calendar links are in the build, but tests failed.",
      "Help pages were released.",
      "Calendar links: the guide was released.",
      "Calendar links work is not complete.",
      "Result from agent worker: finished\n\n(no final message)",
    ]) {
      for (const proposal of [unsafe, advancing]) {
        expect(validatedChanges([row], [report(text)], [proposal]), text).toEqual([]);
      }
    }
  });
  it("does not replay success across a later failure, reopening or ambiguous batch", () => {
    for (const events of [
      [build, report("Tests failed.", 4)],
      [report("Work reopened.", 4), build],
      [build, report("Work reopened.")],
      [{ ...build, ids: ["other"] }],
      [{ ...build, ids: ["feature", "other"] }],
      [{ ...build, truncated: true }],
      [{ ...build, at: "2026-01-01T10:00:00.000Z" }],
      [{ ...build, at: "2026-01-01T11:00:00+02:00" }],
    ])
      expect(validatedChanges([row], events, [unsafe])).toEqual([]);
    for (const proposal of [unsafe, advancing]) {
      expect(validatedChanges([row], [build], [proposal])).toEqual(
        validatedChanges([row], [build], []),
      );
    }
  });
  it("treats testing, inclusion, merging, deployment and release as independent facts", () => {
    const facts = [
      ["Tested", "passed all tests", "Tests passed."],
      ["In the build", "are included in the build", "The change is in the build."],
      ["Merged", "were merged into main", "The change was merged."],
      [
        "Deployed to production",
        "were deployed to production",
        "The change was deployed to production.",
      ],
      ["Released", "were released", "The change was released."],
    ] as const;
    const board = {
      ...row,
      nextDeploy: false,
      outcomes: facts.map(([label]) => ({ label, complete: false })),
    };
    for (const [label, fact, summary] of facts) {
      const events = [report(row.title + " " + fact + ".")];
      expect(validatedChanges([board], events, [unsafe])).toEqual([]);
      expect(validatedChanges([board], events, [advancing])).toEqual([
        {
          id: row.id,
          title: row.title,
          statusKind: "in-progress",
          summary,
          update: summary,
          outcomes: board.outcomes.map((o) => ({ ...o, complete: o.label === label })),
        },
      ]);
    }
  });
  it("does not turn shell lifecycle notices into evidence or unlock corrections", () => {
    for (const event of [
      report("Agent turn finished."),
      report("Calendar links open idle"),
      report("Calendar links settled completed"),
      report("Calendar links settled idle"),
      { ...build, turnOnly: true },
    ]) {
      expect(acceptsEvidence(row.id, row.updatedAt, [event])).toBe(false);
      expect(validatedChanges([row], [event], [unsafe])).toEqual([]);
    }
  });
  it("reports only the supported current stage and preserves unverified outcomes", () => {
    const waiting = { ...unsafe, statusKind: "waiting" as const };
    const [blocked] = validatedChanges(
      [row],
      [report("Calendar links are blocked until the editor returns.")],
      [waiting],
    );
    expect(blocked).toEqual({
      id: row.id,
      title: row.title,
      statusKind: "waiting",
      summary: "Work is blocked.",
      update: "Waiting until the editor returns.",
      waitingOn: "the editor returns",
      signal: "hold",
    });
    const [resumed] = validatedChanges(
      [row],
      [report("The editor returned. Checks have resumed. No results yet.")],
      [advancing],
    );
    expect(resumed).toEqual({
      id: row.id,
      title: row.title,
      statusKind: "in-progress",
      summary: "Checks have resumed.",
      update: "Checks have resumed.",
    });
    expect(
      validatedChanges([row], [report("Calendar links are being tested.")], [advancing])[0]?.update,
    ).toBe("The change is being tested.");
  });
  it("requires separate confirmation of completion after a release", () => {
    const plain = { ...row, nextDeploy: false, outcomes: [] };
    expect(validatedChanges([plain], [report("Calendar links were released.")], [unsafe])).toEqual(
      [],
    );
    expect(
      validatedChanges(
        [plain],
        [report("Calendar links were released. Work is complete.")],
        [unsafe],
      ),
    ).toEqual([
      {
        id: row.id,
        title: row.title,
        statusKind: "done",
        summary: "Work is complete.",
        update: "The change was released. Work is complete.",
        outcomes: [],
      },
    ]);
  });
  it("can reopen a named custom outcome without adopting unrelated model claims", () => {
    const [change] = validatedChanges(
      [row],
      [report("Calendar links: Work offline was reopened.")],
      [advancing],
    );
    expect(change?.update).toBe("Work offline was reopened.");
    expect(change?.outcomes).toEqual(row.outcomes?.map((o) => ({ ...o, complete: false })));
    expect(
      validatedChanges([row], [report("Help pages: Work offline was reopened.")], [advancing]),
    ).toEqual([]);
  });
  it("allows a named new queue entry without ungrounded text or progress", () => {
    const event = { ...report("Calendar links are complete."), ids: [] };
    expect(validatedChanges([], [event], [done])).toEqual([]);
    const queued = { ...unsafe, title: row.title, statusKind: "queued" as const };
    expect(validatedChanges([], [{ ...event, text: "Calendar links queued." }], [queued])).toEqual([
      {
        id: row.id,
        title: row.title,
        summary: "Work is queued.",
        update: "Work is queued.",
        statusKind: "queued",
      },
    ]);
  });
});

it.effect("keeps the batch and full history when reopening with a long optional summary", () =>
  Effect.gen(function* () {
    const label = "People can open the shared calendar without a network";
    const update = label + " was reopened.";
    expect(update.length).toBeGreaterThan(60);
    const stored = {
      ...row,
      state: "done" as const,
      kind: "done" as const,
      outcomes: [{ label, complete: true }, ...done.outcomes.slice(1)],
    };
    const reopening = {
      ...done,
      statusKind: "in-progress" as const,
      update,
      summary: "x".repeat(70),
    };
    const other = { ...done, id: "guide", title: "Help pages", summary: "y".repeat(60) };
    for (const length of [61, 65, 70]) {
      const { changes } = yield* parseChanges(
        JSON.stringify({ changes: [{ ...reopening, summary: "x".repeat(length) }, other] }),
      );
      expect(changes).toHaveLength(2);
      expect(changes[0]).not.toHaveProperty("summary");
      expect(changes[0]?.update).toBe(update);
      expect(changes[1]).toEqual(other);
      const [change] = validatedChanges([stored], [report(row.title + ": " + update)], changes);
      expect(change?.statusKind).toBe("in-progress");
      expect(change?.outcomes?.[0]?.complete).toBe(false);
      const write = statusWrite(stored, change!);
      expect(write?.change.update).toBe(update);
      expect(change?.summary?.length).toBeLessThanOrEqual(60);
    }
    expect(statusWrite(stored, reopening)?.change).not.toHaveProperty("summary");
    expect(statusWrite(undefined, reopening)?.change).toMatchObject({ summary: row.title, update });
    const { changes } = yield* parseChanges(
      JSON.stringify({ changes: [{ ...reopening, summary: undefined }] }),
    );
    expect(changes[0]?.update).toBe(update);
  }),
);

it.effect("preserves reopening history without inferring build withdrawal from failed checks", () =>
  Effect.gen(function* () {
    const stored = {
      ...row,
      state: "done" as const,
      kind: "done" as const,
      outcomes: done.outcomes,
    };
    for (const withdrawn of [false, true]) {
      const update =
        "Work reopened after tests failed." +
        (withdrawn ? " The change is no longer in the build." : "");
      const raw = JSON.stringify({
        changes: [{ ...done, summary: "x".repeat(66), update, statusKind: "in-progress" }],
      });
      const evidence = report(
        "Calendar links were reopened. Tests failed again." +
          (withdrawn ? " The change is no longer in the build." : ""),
      );
      const [change] = validatedChanges([stored], [evidence], (yield* parseChanges(raw)).changes);
      expect(change?.outcomes?.map((o) => o.complete)).toEqual([true, false, !withdrawn]);
      expect(statusWrite(stored, change!)?.change).toMatchObject({
        statusKind: "in-progress",
        summary: "Work reopened after tests failed.",
        update,
      });
    }
  }),
);

describe("workstream evidence across reports", () => {
  const active = { ...done, statusKind: "in-progress" as const };
  it("never transfers a test suite's merge or inclusion to the feature", () => {
    for (const text of [
      "Calendar links tests passed and were merged into main.",
      "Calendar links tests passed and were included in the build. Work is complete.",
      "Calendar links checks passed. Included in this build. Work is complete.",
      "Calendar links verification passed and was released.",
    ]) {
      for (const proposal of [[], [done], [active]])
        expect(validatedChanges([row], [report(text)], proposal), text).toEqual([]);
    }
  });
  it("lets named corrections supersede assigned work without an agent or status tag", () => {
    const board = [{ ...row, agents: [ThreadId.make("worker")] }];
    const release = report(
      "Calendar links were released. Tests passed. Included in this build. Work is complete.",
    );
    for (const text of [
      "Reopening Calendar links after a regression.",
      "Correction: Calendar links was rolled back.",
    ]) {
      expect(affectedRows(board, ["coordinator"], text)).toEqual([row.id]);
      const correction = { ...report(text, 4), ids: [], from: "Coordinator" };
      for (const earlier of [build, release]) {
        expect(validatedChanges(board, [correction, earlier], [done])).toEqual([]);
      }
    }
  });
  it("retains passed checks through a subsequent packaging hold unless invalidated", () => {
    const waiting = { ...active, statusKind: "waiting" as const, waitingOn: "Access" };
    const passed = report("Calendar links passed its tests and packaging started.", 1);
    const hold = report("Calendar links is blocked until access returns.");
    for (const events of [
      [hold, passed],
      [report("Checks for Calendar links succeeded. Packaging is blocked until access returns.")],
    ]) {
      expect(
        validatedChanges([row], events, [waiting])[0]?.outcomes?.map((o) => o.complete),
      ).toEqual([true, true, false]);
    }
    expect(
      validatedChanges([row], [passed, report("Tests failed.", 2), hold], [waiting])[0]
        ?.outcomes?.[1]?.complete,
    ).not.toBe(true);
  });
  it("supports independently reported verification, packaging, queueing and reopening", () => {
    const changes = (text: string) => validatedChanges([row], [report(text)], [active]);
    expect(
      changes("The build contains Calendar links. Verification continues.")[0]?.outcomes?.map(
        (o) => o.complete,
      ),
    ).toEqual([true, false, true]);
    expect(
      changes("Calendar links passed verification. Packaging began.")[0]?.outcomes?.map(
        (o) => o.complete,
      ),
    ).toEqual([true, true, false]);
    expect(
      validatedChanges(
        [row],
        [report("Calendar links returned to the queue.")],
        [{ ...active, statusKind: "queued" }],
      )[0]?.statusKind,
    ).toBe("queued");
    const previous = {
      ...row,
      kind: "done" as const,
      state: "done" as const,
      outcomes: done.outcomes,
    };
    const reopened = report(
      "Reopening Calendar links. The old tests are invalid. The build no longer contains it.",
    );
    expect(
      validatedChanges([previous], [reopened], [active])[0]?.outcomes?.map((o) => o.complete),
    ).toEqual([true, false, false]);
    expect(
      validatedChanges(
        [row],
        [
          report(
            "All checks succeeded. The package contains Calendar links. The assignment is finished.",
          ),
        ],
        [done],
      )[0]?.statusKind,
    ).toBe("done");
  });
});

describe("subjects and current activity", () => {
  const active = { ...done, statusKind: "in-progress" as const };
  it("keeps test pronouns separate from the feature, including in omitted edits", () => {
    for (const claim of [
      "It was included in the build. Work is complete.",
      "It was merged into main.",
      "It was released.",
      "The build contains it. Work is complete.",
    ]) {
      const event = report("Calendar links test passed. " + claim);
      for (const proposals of [[], [done], [active]])
        expect(validatedChanges([row], [event], proposals), claim).toEqual([]);
    }
    expect(
      validatedChanges(
        [row],
        [report("Calendar links passed tests. It was included in the build. Work is complete.")],
        [],
      )[0]?.statusKind,
    ).toBe("done");
  });
  it("maps a later withdrawal in the middle of a sentence to one whole title", () => {
    const search = { ...row, title: "Search", agents: [ThreadId.make("worker")] };
    const correction = {
      ...report("We pulled Search from the build.", 4),
      ids: [],
      from: "Coordinator",
    };
    expect(
      affectedRows(
        [search, { ...row, id: "other", title: "Research" }],
        ["coordinator"],
        correction.text,
      ),
    ).toEqual([row.id]);
    expect(
      validatedChanges([search], [correction, report(build.text.replace(row.title, "Search"))], []),
    ).toEqual([]);
  });
  it("withdraws prior credit after a failed rerun until a new pass", () => {
    const passed = report("Calendar links passed tests.", 1);
    const failed = report("The rerun failed.", 2);
    const waiting = report("Calendar links is blocked until access returns.", 4);
    const prior = {
      ...row,
      outcomes: row.outcomes!.map((o) => ({ ...o, complete: o.label !== "In the build" })),
    };
    for (const events of [
      [failed, passed],
      [waiting, failed, passed],
      [report("Tests passed but the rerun failed.")],
      [waiting, report("The rerun passed.", 3), failed, passed],
    ]) {
      const result = validatedChanges([prior], events, [{ ...done, statusKind: "waiting" }]);
      expect(result[0]?.statusKind).toBe("waiting");
      expect(result[0]?.outcomes?.[1]?.complete).toBe(events.length === 4);
    }
  });
  it("rejects negative or hypothetical activity and keeps affirmative review reports", () => {
    for (const text of [
      "Calendar links is not back in progress.",
      "Calendar links might be open again.",
      "We never started reviewing Calendar links.",
    ])
      expect(validatedChanges([row], [report(text)], [active])).toEqual([]);
    for (const text of [
      "We started reviewing Calendar links.",
      "Calendar links is undergoing review.",
      "The team continued implementing Calendar links.",
    ])
      expect(validatedChanges([row], [report(text)], [active])[0]).toMatchObject({
        statusKind: "in-progress",
        update: text,
      });
    expect(
      validatedChanges(
        [row],
        [report("Calendar links is back on the backlog. Work will restart later.")],
        [{ ...active, statusKind: "queued" }],
      )[0]?.statusKind,
    ).toBe("queued");
  });
});

describe("ordered evidence within one report", () => {
  const active = { ...done, statusKind: "in-progress" as const };
  const waiting = { ...done, statusKind: "waiting" as const };
  it("requires a deliverable subject before carrying a predicate or pronoun forward", () => {
    for (const subject of ["retest", "rerun", "check", "test", "verification", "smoke test"]) {
      for (const claim of [
        "It shipped.",
        "It was merged.",
        "It is in the build. Work is complete.",
        "The build includes it. Work is complete.",
      ]) {
        const text = "Calendar links " + subject + " passed. " + claim;
        for (const proposals of [[], [active], [done]]) {
          expect(validatedChanges([row], [report(text)], proposals), text).toEqual([]);
        }
      }
    }
    for (const claim of ["It shipped.", "It was merged."]) {
      const text = "Calendar links passed checks. " + claim;
      expect(validatedChanges([row], [report(text)], [active])[0]?.update).toContain(
        claim.includes("merged") ? "was merged" : "was released",
      );
    }
  });
  it("does not finish while checks are still underway", () => {
    for (const state of [
      "Tests are still running.",
      "Verification continues.",
      "The rerun is in progress.",
    ]) {
      const text = build.text + " " + state;
      for (const proposals of [[], [done]])
        expect(validatedChanges([row], [report(text)], proposals)).toEqual([]);
      expect(validatedChanges([row], [report(text)], [active])[0]?.outcomes?.[1]?.complete).toBe(
        false,
      );
    }
  });
  it("uses the latest check result independently of a separate dependency", () => {
    const hold = (text: string) => validatedChanges([row], [report(text)], [waiting]);
    for (const text of [
      "Calendar links isn’t blocked by review.",
      "Calendar links aren't waiting for approval.",
      "Calendar links might be blocked by review.",
      "Calendar links was blocked by review but is no longer blocked.",
      "Checks failed. The rerun passed.",
      "Verification failed. The rerun was successful.",
      "Checks failed. The rerun may have succeeded.",
      "Tests failed. The rerun is still running.",
      "Calendar links failed verification but the retest succeeded.",
    ])
      expect(hold(text), text).toEqual([]);
    expect(hold("Checks passed. The rerun failed.")[0]?.statusKind).toBe("waiting");
    const [held] = hold("Checks failed. The rerun passed. Packaging is blocked by review.");
    expect(held?.waitingOn).toBe("review");
    expect(held?.outcomes?.[1]?.complete).toBe(true);
  });
  it("keeps ordinary progress without claiming a check passed", () => {
    for (const text of [
      "Calendar links tests are running.",
      "Calendar links verification is underway.",
      "We are investigating Calendar links.",
      "I’m reviewing Calendar links.",
      "We’re checking Calendar links.",
      "I’m working on Calendar links.",
      "Calendar links are in progress.",
    ]) {
      const [progress] = validatedChanges([row], [report(text)], [active]);
      expect(progress?.statusKind, text).toBe("in-progress");
      expect(progress?.outcomes?.[1]?.complete).not.toBe(true);
    }
  });
});
