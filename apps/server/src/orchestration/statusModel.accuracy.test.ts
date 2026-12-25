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
import { Effect, Schema } from "effect";
import {
  acceptsEvidence,
  affectedRows,
  parseChanges,
  statusOutput,
  statusWrite,
  validatedChanges,
  type Evidence,
} from "./statusModel.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeOutput = Schema.decodeSync(Schema.fromJsonString(statusOutput));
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
          summary: "Checks passed.",
          update: "Checks passed.",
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
          // Nothing usable was said, so the row keeps its own wording.
          if (!change) continue;
          expect(change, text).toMatchObject({ title: row.title, statusKind: row.kind });
          const write = statusWrite(row, change)!;
          expect(write.change).not.toHaveProperty("outcomes");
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
      expect(write?.change).not.toHaveProperty("outcomes");
      if (stored.kind === "done")
        expect(write?.change).toEqual({ kind: "upsert", id: row.id, update: change?.update });
    }
  });
  it.each([
    "Calendar links passed tests. The latest rerun failed.",
    "Calendar links passed tests. Those results were withdrawn.",
    "Calendar links passed tests. Correction. That result was for calendar fonts.",
    "Calendar links passed tests. Retesting is underway.",
    "Calendar links failed verification. Calendar fonts was fixed and tests passed.",
    "If the fix works, tests passed.",
  ])("withholds Tested with or without an edit for %s", (text) => {
    for (const proposals of [[], [active]]) {
      const [change] = validatedChanges([row], [report(text)], proposals);
      expect(change?.outcomes).toBeUndefined();
    }
  });

  it("keeps test news in text without ticking or clearing coordinator outcomes", () => {
    const passed = report("Calendar links passed tests.", 1);
    const failed = report("The rerun failed.", 2);
    const held = report("Packaging is blocked by review.", 4);
    for (const outcomes of [row.outcomes!, tested]) {
      const stored = { ...row, outcomes };
      const proposal = { ...active, outcomes: outcomes === tested ? row.outcomes! : tested };
      expect(statusWrite(stored, proposal)?.change).not.toHaveProperty("outcomes");
      for (const proposals of [[], [proposal]]) {
        const [news] = validatedChanges([stored], [passed], proposals);
        expect(news?.update).toBe("Checks passed.");
        expect(news).not.toHaveProperty("outcomes");
      }
      const [problem] = validatedChanges([stored], [passed, failed], [proposal]);
      expect(problem?.update).toBe("Checks failed.");
      expect(problem).not.toHaveProperty("outcomes");
      for (const events of [
        [held, passed],
        [held, failed, passed],
      ]) {
        const [hold] = validatedChanges([stored], events, [{ ...proposal, statusKind: "waiting" }]);
        expect(hold?.statusKind).toBe("waiting");
        expect(hold).not.toHaveProperty("outcomes");
      }
    }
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
  it.effect(
    "shows ordinary sentences and discards protected claims before row and history writes",
    () =>
      Effect.gen(function* () {
        const progress = "The missing license arrived. Checks resumed.";
        const protectedClaims = "Completed, merged, included in the build and released.";
        const response = {
          id: row.id,
          title: row.title,
          statusKind: "in-progress",
          progress,
          protectedClaims,
        } as const;
        const raw = Schema.encodeSync(Schema.fromJsonString(statusOutput))({ changes: [response] });
        const { changes } = yield* parseChanges(raw);
        expect(changes[0]).not.toHaveProperty("protectedClaims");
        for (const stored of [
          row,
          { ...row, kind: "done" as const },
          { ...row, kind: "your-move" as const },
        ]) {
          const [change] = validatedChanges(
            [stored],
            [report("The license arrived. Checks have resumed.")],
            changes,
          );
          const write = statusWrite(stored, change!)?.change;
          expect(write?.update).toBe(progress);
          expect(JSON.stringify([change, write])).not.toContain(protectedClaims);
          if (stored === row)
            expect(write).toMatchObject({ summary: "The missing license arrived." });
          else expect(write).toEqual({ kind: "upsert", id: row.id, update: progress });
        }
      }),
  );
  it.effect("ordinary prose has no authority over stages or coordinator outcomes", () =>
    Effect.gen(function* () {
      for (const outcomes of [row.outcomes!, tested]) {
        const stored = { ...row, outcomes };
        for (const statusKind of ["done", "waiting", "queued", "in-progress"]) {
          const response = {
            id: row.id,
            title: row.title,
            statusKind,
            progress: "Work is complete. Merged and released in the build.",
          };
          const { changes } = yield* parseChanges(JSON.stringify({ changes: [response] }));
          const [change] = validatedChanges([stored], [build], changes);
          const write = statusWrite(stored, change!)?.change;
          expect(write).toMatchObject({ statusKind: stored.kind });
          expect(write).not.toHaveProperty("outcomes");
          expect(change).not.toHaveProperty("outcomes");
          expect(validatedChanges([], [build], changes)).toEqual([]);
        }
      }
    }),
  );
  it.effect("keeps blocker details in progress and ignores malformed or unsplit wording", () =>
    Effect.gen(function* () {
      const progress = "Checks failed because the license is missing. Renew it to resume.";
      const request = {
        id: row.id,
        title: row.title,
        statusKind: "waiting",
        progress,
        signal: "hold",
      };
      const { changes } = yield* parseChanges(
        JSON.stringify({
          changes: [request, { ...request, progress: "One. Two. Three." }, unsafe],
        }),
      );
      const [change] = validatedChanges(
        [row],
        [report("Checks failed. Work is blocked.")],
        changes,
      );
      expect(change).toMatchObject({ update: progress, statusKind: "waiting", signal: "hold" });
      expect(changes[1]).toHaveProperty("progress", "One. Two.");
      expect(changes[2]).toEqual({
        id: row.id,
        title: unsafe.title,
        statusKind: "done",
        signal: "risk",
      });
    }),
  );
  it.effect("retains a valid batch when a proposed summary is long", () =>
    Effect.gen(function* () {
      const { changes } = yield* parseChanges(
        JSON.stringify({ changes: [{ ...unsafe, summary: "x".repeat(70) }, active] }),
      );
      expect(changes).toHaveLength(2);
      expect(changes[0]).not.toHaveProperty("summary");
      expect(validatedChanges([row], [build], changes)[0]?.update).toBe("Checks passed.");
    }),
  );
  it.effect("drops or repairs one malformed change without losing the rest of the batch", () =>
    Effect.gen(function* () {
      const other = { ...row, id: "search", title: "Search" };
      const good = {
        id: other.id,
        title: other.title,
        statusKind: "in-progress",
        progress: "Search highlights matched words.",
      };
      const progress = "Checks failed because the license is missing.";
      const change = { id: row.id, title: row.title, statusKind: "waiting", progress };
      const events = [
        report("Checks failed. The license is missing."),
        { ...report("Search highlights matched words."), ids: [other.id] },
      ];
      for (const [slip, fixed] of [
        [{ statusKind: "hold" }, { statusKind: "waiting", signal: "hold" }],
        [
          { statusKind: "risk", signal: "It failed." },
          { statusKind: "waiting", signal: "risk" },
        ],
        [{ signal: "The license is missing." }, { statusKind: "waiting" }],
        [{ signal: null, protectedClaims: null }, { statusKind: "waiting" }],
        [{ statusKind: " Waiting " }, { statusKind: "waiting" }],
        [{ statusKind: "IN_PROGRESS" }, { statusKind: "in-progress" }],
        [{ statusKind: "InProgress" }, { statusKind: "in-progress" }],
        [{ statusKind: "In progress" }, { statusKind: "in-progress" }],
        [
          { statusKind: "HOLD", signal: "Risk." },
          { statusKind: "waiting", signal: "risk" },
        ],
        [{ statusKind: 3 }, undefined],
        [{ statusKind: "blocked" }, undefined],
        [{ statusKind: "Decide" }, undefined],
        [{ statusKind: "your-move" }, undefined],
        [{ question: "Renew it?" }, undefined],
        [{ progress: "" }, undefined],
      ] as const) {
        const raw = encodeJson({ changes: [{ ...change, ...slip }, good] });
        for (const reply of [
          raw,
          "```json\n" + raw + "\n```",
          "Here is the update:\n" + raw + "\nLet me know if you need more.",
          raw.replace(/\}$/, ',"notes":"none"}'),
        ]) {
          const { changes } = yield* parseChanges(reply);
          expect(changes, raw).toStrictEqual([
            ...(fixed ? [{ id: row.id, title: row.title, progress, ...fixed }] : []),
            good,
          ]);
          expect(validatedChanges([row, other], events, changes).at(-1)?.update).toBe(
            good.progress,
          );
        }
        const provider = decodeOutput(raw);
        expect(provider.changes).toHaveLength(fixed ? 2 : 1);
      }
    }),
  );
  it.effect("gives a repaired hold no more authority than the evidence supports", () =>
    Effect.gen(function* () {
      const { changes } = yield* parseChanges(
        encodeJson({
          changes: [{ id: row.id, title: row.title, statusKind: "hold", progress: "Links open." }],
        }),
      );
      const [change] = validatedChanges([row], [report("Links open in the app.")], changes);
      expect(change).toMatchObject({ statusKind: "in-progress", update: "Links open." });
      expect(change).not.toHaveProperty("signal");
      for (const kind of ["done", "your-move"] as const) {
        const stored = { ...row, kind };
        const [guarded] = validatedChanges([stored], [report("Links open in the app.")], changes);
        expect(statusWrite(stored, guarded!)?.change).toEqual({
          kind: "upsert",
          id: row.id,
          update: "Links open.",
        });
      }
    }),
  );
  it("keeps the current summary when the proposed wording cannot be used", () => {
    const rejected = { ...active, progress: "Receipt abcdef012 (scope v2)." };
    for (const kind of ["in-progress", "queued", "waiting"] as const)
      expect(
        validatedChanges(
          [{ ...row, kind }],
          [report("The importer handles more files.")],
          [{ ...rejected, statusKind: kind }],
        ),
      ).toEqual([]);
    // A stock activity phrase goes to history without replacing the summary.
    expect(
      validatedChanges([row], [report("Calendar links are being tested.")], [rejected]),
    ).toMatchObject([{ summary: row.summary, update: "The change is being tested." }]);
    const progress =
      "Links from shared calendars now open in the right account on every supported device.";
    expect(
      validatedChanges([row], [report("Shared links work.")], [{ ...active, progress }]),
    ).toMatchObject([{ summary: row.summary, update: progress }]);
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

  it("omits external waits and retains real activity when proposed prose is cryptic", () => {
    for (const target of [
      "App Review",
      "the next release",
      "Apple App Review",
      "Apple’s App Store review",
      "Apple to approve the app",
      "Apple's App Store approval",
      "Apple to review the build",
    ])
      expect(
        validatedChanges(
          [row],
          [report("Calendar links is waiting for " + target + ".")],
          [{ ...active, statusKind: "waiting" }],
        ),
      ).toEqual([]);
    const [change] = validatedChanges(
      [row],
      [report("Checks failed.")],
      [{ ...active, statusKind: "waiting", progress: "Receipt abcdef012 (scope v2)." }],
    );
    expect(change).toMatchObject({ statusKind: "waiting", signal: "hold" });
    expect(change?.update).not.toContain("Receipt");
  });
  it("retains internal review work and actionable Apple review failures", () => {
    const waiting = [{ ...active, statusKind: "waiting" as const }];
    expect(
      validatedChanges(
        [row],
        [report("Calendar links is waiting for the team to prepare for Apple App Review.")],
        waiting,
      ),
    ).toMatchObject([
      { statusKind: "waiting", waitingOn: "team to prepare for Apple App Review", signal: "clear" },
    ]);
    const failure = "Apple’s App Store review is blocked by a missing login.";
    expect(validatedChanges([row], [report(failure)], waiting)).toMatchObject([
      { statusKind: "waiting", waitingOn: failure, signal: "hold" },
    ]);
  });

  it("never takes a bare hold label as evidence", () => {
    for (const text of [
      "Work is blocked.",
      "Blocked.",
      "Waiting for Investigation.",
      "Waiting for Blocker resolution.",
      "Stopped.",
    ]) {
      const [result] = validatedChanges(
        [row],
        [report(text)],
        [{ ...active, statusKind: "waiting", signal: "hold" }],
      );
      expect(result?.signal).not.toBe("hold");
    }
  });
  it("keeps routine waits calm even when a proposal claims risk", () => {
    for (const target of ["approval", "the test build"]) {
      const [change] = validatedChanges(
        [row],
        [report(`Calendar links is waiting for ${target}.`)],
        [{ ...active, statusKind: "waiting", signal: "risk" }],
      );
      expect(change).toMatchObject({ statusKind: "waiting", signal: "clear" });
    }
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
      for (const outcomes of [row.outcomes!, tested]) {
        const stored = { ...row, outcomes };
        const { changes } = yield* parseChanges(
          JSON.stringify({
            changes: [
              {
                id: row.id,
                title: row.title,
                statusKind: "done",
                progress: "All work is complete. The feature shipped.",
                protectedClaims: "Merged into main.",
              },
            ],
          }),
        );
        const [change] = validatedChanges([stored], [build], changes);
        const write = {
          type: command.type,
          actor: "status-model",
          projectId,
          commandId: CommandId.make("status-model:checks"),
          createdAt: command.createdAt,
          ...statusWrite(stored, change!)!,
        } as const;
        const event = yield* decideStatusSet(model(stored), write);
        expect(event).toMatchObject({
          payload: { status: { kind: stored.kind, outcomes } },
        });
        expect(JSON.stringify(event)).not.toContain("Merged into main.");
        yield* Effect.flip(
          decideStatusSet(model(stored), {
            ...write,
            change: { ...write.change, outcomes: outcomes === tested ? row.outcomes! : tested },
          }),
        );
      }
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
        summary: "Checks passed.",
        update: "Checks passed.",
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
