import {
  CommandId,
  ProjectId,
  ThreadId,
  type OrchestrationReadModel,
  type ProjectStatus,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { decideStatusSet } from "./statusDecider.ts";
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

const tested = row.outcomes!.map((o) => (o.label === "Tested" ? { ...o, complete: true } : o));
const active = { ...done, statusKind: "in-progress" as const };
const unsafe = {
  ...done,
  title: "Everything shipped",
  summary: "Already released.",
  update: "Merged and in production.",
  waitingOn: "Released",
  signal: "risk" as const,
};

describe("plain progress from untrusted reports", () => {
  it("recovers both omitted edits as ordinary test progress without crediting completion", () => {
    const burst = [
      report("Checks failed. Work is blocked.", 1),
      report("The issue was fixed and checks restarted.", 2),
      report("Calendar links passed all tests and are now in the build. All work is complete."),
    ];
    for (const events of [[build], burst, burst.toReversed()]) {
      expect(validatedChanges([row], events, [])).toEqual([
        {
          id: row.id,
          title: row.title,
          statusKind: row.kind,
          outcomes: tested,
          summary: "The team reported test results.",
          update: "The team reported test results.",
        },
      ]);
    }
  });

  it("keeps every surface free of milestone claims, regardless of the speaker or proposed stage", () => {
    for (const from of ["Agent", "Manager", "Coordinator"]) {
      for (const text of [
        "Calendar links shipped.",
        "Calendar links was merged into main.",
        "Calendar links retest passed. It was released.",
        "Calendar links is in the build.",
        "Calendar links: Work offline is complete.",
        "Calendar links is done.",
        "Calendar links rolled back. All checks were withdrawn.",
      ]) {
        for (const statusKind of ["in-progress", "done", "queued", "waiting"] as const) {
          const [change] = validatedChanges(
            [row],
            [{ ...report(text), from }],
            [{ ...unsafe, statusKind }],
          );
          expect(change, text).toMatchObject({ title: row.title, statusKind: row.kind });
          const write = statusWrite(row, change!);
          expect(
            write && "outcomes" in write.change ? write.change.outcomes : row.outcomes,
          ).toEqual(text.includes("retest passed") ? tested : row.outcomes);
          expect(write?.change).not.toHaveProperty("waitingOn");
          expect(
            JSON.stringify([
              change?.summary,
              change?.update,
              change?.waitingOn,
              write && "summary" in write.change ? write.change.summary : undefined,
              write?.change.update,
            ]),
          ).not.toMatch(/shipped|merged|production|released|in the build|complete|done|withdrawn/i);
        }
      }
    }
  });
  it("preserves queued, waiting and finished coordinator rows on unproved completion", () => {
    for (const stored of [
      { ...row, kind: "queued" as const, state: "queued" as const },
      { ...row, kind: "waiting" as const, waitingOn: "Review", signal: "hold" as const },
      { ...row, kind: "done" as const, state: "done" as const, outcomes: done.outcomes },
    ]) {
      const [change] = validatedChanges([stored], [build], [unsafe]);
      expect(change?.statusKind).toBe(stored.kind);
      expect(change?.waitingOn).toBe(stored.waitingOn);
      expect(change?.signal).toBe(stored.signal);
      const write = statusWrite(stored, change!);
      if (stored.kind !== "done") expect(write?.change).toMatchObject({ outcomes: tested });
      if (stored.kind === "done")
        expect(write?.change).toEqual({ kind: "upsert", id: row.id, update: change?.update });
    }
  });
  it.each([
    "Calendar links passed tests.",
    "Calendar links passed tests. Packaging is underway.",
    "Calendar links failed tests. The rerun passed.",
  ])("credits unambiguous test progress with or without an edit for %s", (text) => {
    for (const proposals of [[], [active]]) {
      expect(validatedChanges([row], [report(text)], proposals)[0]?.outcomes).toEqual(tested);
    }
  });

  it.each([
    "Calendar links passed tests. Actually, they did not.",
    "Calendar links passed tests. I take that back.",
    "Calendar links passed tests. It was retracted.",
    "Calendar links passed tests. Ignore what I said. Packaging began.",
    "Calendar links passed tests. They didn’t. Tests passed.",
    "Calendar links passed tests. Unconfirmed.",
    "Calendar links passed tests. The latest rerun failed.",
    "Calendar links passed tests. The final rerun failed.",
    "Calendar links passed tests. Our second verification is inconclusive.",
    "Calendar links passed tests, but the full suite failed.",
    "Calendar links passed tests. The full suite is pending.",
    "Calendar links passed tests. It did not pass.",
    "Calendar links passed tests. That was incorrect.",
    "Calendar links passed tests. The final rerun failed. Tests passed.",
    "Calendar links failed tests. Checks passed.",
    "Calendar links passed tests. The independent checks are pending.",
    "Calendar links passed tests. Those results were withdrawn.",
    "Calendar links passed tests. Correction. That result was for calendar fonts.",
    "Calendar links passed tests. Retesting is underway.",
    "Calendar links failed verification. Calendar fonts was fixed and tests passed.",
    "If the fix works, tests passed.",
  ])("withholds Tested with or without an edit for %s", (text) => {
    for (const proposals of [[], [active]]) {
      const [change] = validatedChanges([row], [report(text)], proposals);
      expect(change?.outcomes?.find((o) => o.label === "Tested")?.complete).not.toBe(true);
    }
  });

  it("updates only Tested from the latest unambiguous check, including across a packaging hold", () => {
    const passed = report("Calendar links passed tests.", 1);
    const failed = report("The rerun failed.", 2);
    const held = report("Packaging is blocked by review.", 4);
    const wait = { ...unsafe, statusKind: "waiting" as const };
    expect(validatedChanges([row], [held, passed], [wait])[0]?.outcomes).toEqual(tested);
    expect(
      validatedChanges([{ ...row, outcomes: tested }], [held, failed, passed], [wait])[0]?.outcomes,
    ).toEqual(row.outcomes);
    expect(
      validatedChanges([row], [held, failed, passed, report("The rerun passed.")], [wait])[0]
        ?.outcomes,
    ).toEqual(tested);
    expect(
      validatedChanges([row], [held, passed, report("Checks failed.", 1)], [wait])[0]?.outcomes,
    ).toBeUndefined();
    const unclear = report("The final rerun failed. Packaging is blocked by review.");
    expect(validatedChanges([row], [passed, unclear], [wait])[0]?.outcomes).toBeUndefined();
    const retracted = report("Actually, they did not. Packaging is blocked by review.");
    expect(validatedChanges([row], [passed, retracted], [wait])[0]?.outcomes).toBeUndefined();
    const withdrawn = report("Those results were withdrawn. Packaging is blocked by review.");
    const [hold] = validatedChanges([row], [passed, withdrawn], [wait]);
    expect(hold?.statusKind).toBe("waiting");
    expect(hold?.outcomes).toBeUndefined();
    const last = {
      ...row,
      outcomes: done.outcomes.map((o) => ({ ...o, complete: o.label !== "Tested" })),
    };
    expect(validatedChanges([last], [passed], [unsafe])[0]?.outcomes).toBeUndefined();
  });
  it("does not launder milestone claims through a blocker or a new title", () => {
    const [hold] = validatedChanges(
      [row],
      [report("Calendar links is blocked by a change that shipped.")],
      [{ ...unsafe, statusKind: "waiting" }],
    );
    expect(hold?.statusKind).toBe("waiting");
    expect(JSON.stringify(hold)).not.toMatch(/released|shipped|production/i);
    expect(
      validatedChanges(
        [],
        [{ ...report("Everything shipped queued."), ids: [] }],
        [{ ...unsafe, statusKind: "queued" }],
      ),
    ).toEqual([]);
    expect(statusWrite(undefined, unsafe)).toBeUndefined();
  });
  it("leaves ambiguous, stale, truncated, unchanged and lifecycle reports alone", () => {
    for (const events of [
      [build, report("Checks failed.")],
      [{ ...build, truncated: true }],
      [{ ...build, ids: [row.id, "other"] }],
      [{ ...build, at: row.updatedAt }],
      [report(row.summary)],
      [report("Agent turn finished.")],
      [report("Calendar links settled completed")],
      [{ ...build, turnOnly: true }],
    ])
      expect(validatedChanges([row], events, [unsafe])).toEqual([]);
    expect(validatedChanges([row], [report("No change since the last report.")], [])).toEqual([]);
    expect(acceptsEvidence(row.id, row.updatedAt, [{ ...build, turnOnly: true }])).toBe(false);
  });
  it.effect("retains a valid batch when a proposed summary is long", () =>
    Effect.gen(function* () {
      const { changes } = yield* parseChanges(
        JSON.stringify({ changes: [{ ...unsafe, summary: "x".repeat(70) }, active] }),
      );
      expect(changes).toHaveLength(2);
      expect(changes[0]).not.toHaveProperty("summary");
      expect(validatedChanges([row], [build], changes)[0]?.update).toBe(
        "The team reported test results.",
      );
    }),
  );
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
        expect(validatedChanges(board, [correction, earlier], [done])[0]?.statusKind).toBe(
          "in-progress",
        );
      }
    }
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

  it("uses the latest verification activity and keeps independent blockers", () => {
    const waiting = { ...active, statusKind: "waiting" as const };
    for (const text of [
      "Calendar links isn’t blocked by review.",
      "Checks failed. The rerun passed.",
      "Tests failed. The rerun is still running.",
    ]) {
      const [change] = validatedChanges([row], [report(text)], [waiting]);
      expect(change?.statusKind).not.toBe("waiting");
    }
    for (const text of [
      "Tests passed. The rerun failed.",
      "Checks failed. The rerun passed. Packaging is blocked by review.",
    ]) {
      expect(validatedChanges([row], [report(text)], [waiting])[0]?.statusKind).toBe("waiting");
    }
    expect(
      validatedChanges([row], [report(build.text + " Tests are still running.")], [done])[0]
        ?.update,
    ).toBe("Verification is underway.");
  });
  it("keeps ordinary progress and supported queue or resume transitions", () => {
    for (const [text, expected] of [
      ["I’m reviewing Calendar links.", "The team is reviewing the change."],
      ["We’re checking Calendar links.", "The team is checking the change."],
      ["Calendar links is undergoing review.", "The change is under review."],
      ["Calendar links are being tested.", "The change is being tested."],
      ["Calendar links tests are running.", "Verification is underway."],
      ["Calendar links passed verification. Packaging began.", "Packaging is underway."],
    ] as const)
      expect(validatedChanges([row], [report(text)], [active])[0]?.update).toBe(expected);
    expect(
      validatedChanges(
        [row],
        [report("Calendar links returned to the queue.")],
        [{ ...active, statusKind: "queued" }],
      )[0]?.statusKind,
    ).toBe("queued");
    const waiting = { ...row, kind: "waiting" as const, waitingOn: "Access" };
    expect(
      validatedChanges(
        [waiting],
        [report("The license arrived. Checks have resumed. No results yet.")],
        [active],
      )[0]?.statusKind,
    ).toBe("in-progress");
  });
});

it.effect(
  "keeps coordinator completion, rollback and removal authoritative over pending reports",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project");
      const owner = ThreadId.make("owner");
      const model = (stored: ProjectStatus) =>
        ({
          projects: [
            {
              id: projectId,
              deletedAt: null,
              assistant: { coordinatorThreadId: owner, statuses: [stored] },
            },
          ],
          threads: [{ id: owner, projectId, deletedAt: null, archivedAt: null }],
        }) as unknown as OrchestrationReadModel;
      const command = {
        type: "project.status.set",
        projectId,
        actorThreadId: owner,
        commandId: CommandId.make("mcp-status:finish"),
        createdAt: report("", 4).at,
      } as const;
      const finish = yield* decideStatusSet(model(row), {
        ...command,
        change: { kind: "upsert", ...done },
      });
      expect(finish).toMatchObject({
        payload: {
          status: { kind: "done", outcomes: done.outcomes },
          update: { actor: "coordinator" },
        },
      });
      const finished = {
        ...row,
        kind: "done" as const,
        state: "done" as const,
        outcomes: done.outcomes,
        updatedAt: command.createdAt,
      };
      const rollback = yield* decideStatusSet(model(finished), {
        ...command,
        commandId: CommandId.make("mcp-status:rollback"),
        createdAt: report("", 5).at,
        change: {
          kind: "upsert",
          id: row.id,
          statusKind: "in-progress",
          summary: "Reopened for review.",
          outcomes: row.outcomes!,
        },
      });
      expect(rollback).toMatchObject({
        payload: {
          status: { kind: "in-progress", outcomes: row.outcomes },
          update: { actor: "coordinator" },
        },
      });
      const reopened = { ...row, updatedAt: report("", 5).at };
      expect(validatedChanges([reopened], [build], [done])).toEqual([]);
      const [late] = validatedChanges([reopened], [report(build.text, 6)], [done]);
      expect(statusWrite(reopened, late!)?.change).toEqual({
        kind: "upsert",
        id: row.id,
        statusKind: "in-progress",
        outcomes: tested,
        summary: "The team reported test results.",
        update: "The team reported test results.",
      });
      const removal = yield* decideStatusSet(model(reopened), {
        ...command,
        commandId: CommandId.make("mcp-status:remove"),
        createdAt: report("", 7).at,
        change: { kind: "remove", id: row.id },
      });
      expect(removal).toMatchObject({ payload: { status: null } });
      expect(validatedChanges([], [build], [active])).toEqual([]);
      expect(statusWrite(undefined, late!)).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
);
