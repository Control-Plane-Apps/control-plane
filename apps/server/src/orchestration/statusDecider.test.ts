import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationReadModel,
  ProjectId,
  type ProjectStatus,
  TaskId,
  ThreadId,
} from "@cp/contracts";
import * as Effect from "effect/Effect";

import * as Legacy from "../reach/status139.fixture.ts";
import { applyStatusUpsert, decideStatusAction } from "./statusDecider.ts";

const NOW = "2026-11-10T12:00:00.000Z";
const LATER = "2026-11-10T13:00:00.000Z";
const readModel = { projects: [], threads: [] } as unknown as OrchestrationReadModel;

/** A record written before the compact-row limits: long lines, no answer label. */
const LEGACY: ProjectStatus = {
  id: "release",
  title: "Release 18.6",
  state: "needs-you",
  summary: `On Preview with pricing, TREC fixes, report link, chat files and documents by state. ${"x".repeat(100)}`,
  decision: {
    question: `Ship to Production once green, or test Preview yourself first? ${"y".repeat(100)}`,
    recommendation: "Ship to Production once #3116 and #3140 are green, TREC dry run first",
    deadline: "2026-11-12T17:00:00.000Z",
    openedAt: NOW,
    autoAccept: { openedAt: NOW, enabledAt: NOW },
  },
  updatedAt: NOW,
};

const upsert = (
  change: Record<string, unknown>,
  statuses: ReadonlyArray<ProjectStatus> = [LEGACY],
) =>
  applyStatusUpsert({
    readModel,
    projectId: "p",
    statuses,
    change: { kind: "upsert", id: "release", ...change } as never,
    now: LATER,
  });

describe("compact row limits", () => {
  it("refuses new writes past the collapsed-row limits, with the limit in the reason", () => {
    const fresh = { id: "new", title: "New", summary: "Fine." };
    const refuse = (change: Record<string, unknown>) => upsert({ ...fresh, ...change }, []);
    expect(refuse({ summary: "s".repeat(61) })).toBe("The summary is at most 60 characters.");
    expect(refuse({ question: "q".repeat(81), recommendation: "r", answer: "a" })).toBe(
      "The question is at most 80 characters.",
    );
    expect(refuse({ question: "Q?", recommendation: "r", answer: "a".repeat(25) })).toBe(
      "The answer label is at most 24 characters.",
    );
    expect(refuse({ question: "Q?", recommendation: "Do the thing" })).toBe(
      "A decision needs your recommended answer as a short button label (answer).",
    );
    expect(
      refuse({ question: "Q?", recommendation: "Do the thing", answer: "Do it" }),
    ).toMatchObject({
      decision: {
        question: "Q?",
        recommendation: "Do the thing",
        answer: "Do it",
        openedAt: LATER,
      },
    });
  });

  it("keeps an older record's long text and version when other fields change", () => {
    const next = upsert({ agents: [] }) as ProjectStatus;
    expect(next.summary).toBe(LEGACY.summary);
    expect(next.decision).toEqual(LEGACY.decision);
    // The opt-in the user gave this version survives an unrelated edit.
    expect(next.decision?.autoAccept).toEqual(LEGACY.decision?.autoAccept);
  });

  it("adds a why without changing the version the user opted in to", () => {
    const next = upsert({ why: "The TREC script runs dry first." }) as ProjectStatus;
    expect(next.decision?.openedAt).toBe(NOW);
    expect(next.decision?.autoAccept).toBeDefined();
    expect(next.decision?.why).toBe("The TREC script runs dry first.");
  });

  it("requires an answer label to re-ask an older question, and restamps it", () => {
    expect(upsert({ question: "Ship once green?" })).toBe(
      "A decision needs your recommended answer as a short button label (answer).",
    );
    const next = upsert({
      question: "Ship once green?",
      answer: "Ship once green",
    }) as ProjectStatus;
    expect(next.decision).toMatchObject({ answer: "Ship once green", openedAt: LATER });
    expect(next.decision?.autoAccept).toBeUndefined();
  });

  it("treats a new answer label as a new version, which drops the opt-in", () => {
    const labelled = upsert({ answer: "Ship once green" }) as ProjectStatus;
    expect(labelled.decision?.openedAt).toBe(LATER);
    expect(labelled.decision?.autoAccept).toBeUndefined();
  });

  it("restamps the second answer and drops prior consent", () => {
    const labelled = upsert({ answer: "Ship", secondAnswer: "Wait" }) as ProjectStatus;
    const next = upsert({ secondAnswer: "Keep testing" }, [labelled]) as ProjectStatus;
    expect(next.decision?.openedAt).not.toBe(labelled.decision?.openedAt);
    expect(next.decision?.secondAnswer).toBe("Keep testing");
    expect(next.decision?.autoAccept).toBeUndefined();
  });

  it("needs a fresh label for a new question or recommendation, not the old one", () => {
    const labelled = upsert({ question: "Ship now?", answer: "Ship now" }) as ProjectStatus;
    const statuses = [labelled];
    expect(upsert({ recommendation: "Hold until QA signs off Monday" }, statuses)).toBe(
      "A decision needs your recommended answer as a short button label (answer).",
    );
    expect(upsert({ question: "Wait for QA?" }, statuses)).toBe(
      "A decision needs your recommended answer as a short button label (answer).",
    );
    // A deadline-only change keeps the label it already had.
    const moved = upsert({ deadline: "2026-11-13T17:00:00.000Z" }, statuses) as ProjectStatus;
    expect(moved.decision?.answer).toBe("Ship now");
  });

  it("asks an older decision for a label when its deadline moves", () => {
    expect(upsert({ deadline: "2026-11-13T17:00:00.000Z" })).toBe(
      "A decision needs your recommended answer as a short button label (answer).",
    );
  });

  it("drops the old why when the recommendation is reworded", () => {
    const withWhy = upsert({ why: "CI is green." }) as ProjectStatus;
    const next = upsert({ recommendation: "Hold until QA on Monday", answer: "Hold" }, [
      withWhy,
    ]) as ProjectStatus;
    expect(next.decision?.recommendation).toBe("Hold until QA on Monday");
    expect(next.decision?.why).toBeUndefined();
    const explained = upsert(
      { recommendation: "Hold until QA on Monday", answer: "Hold", why: "QA finds more." },
      [withWhy],
    ) as ProjectStatus;
    expect(explained.decision?.why).toBe("QA finds more.");
  });

  it("clears a why without needing a decision", () => {
    const plain: ProjectStatus = {
      id: "release",
      title: "R",
      state: "working",
      summary: "S",
      updatedAt: NOW,
    };
    expect(upsert({ why: "" }, [plain])).toMatchObject({ summary: "S" });
    const withWhy = upsert({ why: "Because." }) as ProjectStatus;
    expect((upsert({ why: "" }, [withWhy]) as ProjectStatus).decision?.why).toBeUndefined();
  });
});

describe("linked-machine Status agents", () => {
  it("accepts only placement records owned by this Project", () => {
    const write = (agent: string) =>
      applyStatusUpsert({
        readModel: {
          ...readModel,
          projects: [{ id: "p", assistant: { coordinatorThreadId: "owner" } }],
        } as unknown as OrchestrationReadModel,
        projectId: "p",
        placements: [
          { homeProjectId: "p", threadId: "remote", statusOwnerId: "owner", state: "open" },
          { homeProjectId: "p", threadId: "never-placed", statusOwnerId: "other", state: "open" },
          { homeProjectId: "other", threadId: "foreign", statusOwnerId: "owner", state: "open" },
        ],
        statuses: [LEGACY],
        change: { kind: "upsert", id: "release", agents: [agent] } as never,
        now: LATER,
      });
    expect(write("remote")).toMatchObject({ agents: ["remote"] });
    expect(write("never-placed")).toContain("is not a thread in this Project");
    expect(write("foreign")).toContain("is not a thread in this Project");
    expect(write("invented")).toContain("is not a thread in this Project");
  });
});

it("preserves explicit waiting signals until cleared or the work changes kind", () => {
  const row = upsert(
    {
      statusKind: "waiting",
      title: "Release",
      summary: "Review",
      waitingOn: "Review",
      signal: "hold",
    },
    [],
  ) as ProjectStatus;
  expect(row.signal).toBe("hold");
  expect(upsert({ statusKind: "waiting", summary: "Later" }, [row])).toMatchObject({
    signal: "hold",
  });
  expect(upsert({ statusKind: "waiting", signal: "clear" }, [row])).not.toHaveProperty("signal");
  expect(upsert({ statusKind: "done" }, [row])).not.toHaveProperty("signal");
  expect(typeof upsert({ statusKind: "done", signal: "risk" }, [row])).toBe("string");
});

describe("a line moved out of Next deploy", () => {
  const removedDeploy = { version: "1.2.3", explicit: true };
  const line = (removed: ProjectStatus["removedDeploy"] = removedDeploy): ProjectStatus => ({
    id: "release",
    title: "Export",
    state: "working",
    kind: "in-progress",
    summary: "Being built",
    nextDeploy: false,
    ...(removed ? { removedDeploy: removed } : {}),
    updatedAt: NOW,
  });
  const restored = { nextDeploy: true, deployVersion: "1.2.3", deployVersionExplicit: true };

  it("keeps its release through ordinary edits", () => {
    for (const change of [
      { summary: "Nearly done" },
      { nextDeploy: false },
      { statusKind: "done" },
      { agents: [] },
    ]) {
      const next = upsert(change, [line()]);
      expect(next).toMatchObject({ nextDeploy: false, removedDeploy });
      expect(next).not.toHaveProperty("deployVersion");
    }
  });

  it("gets its release back when the coordinator moves it back or names a new one", () => {
    const back = upsert({ nextDeploy: true }, [line()]);
    expect(back).toMatchObject(restored);
    expect(back).not.toHaveProperty("removedDeploy");
    const renamed = upsert({ deployVersion: "2.0.0" }, [line()]);
    expect(renamed).toMatchObject({ ...restored, deployVersion: "2.0.0" });
    expect(renamed).not.toHaveProperty("removedDeploy");
    // A version an older server filled in was never the coordinator's choice.
    const filled = upsert({ nextDeploy: true }, [line({ version: "1.2.3" })]);
    expect(filled).not.toHaveProperty("deployVersion");
    expect(filled).not.toHaveProperty("removedDeploy");
  });

  /** The user moves the line with the buttons on the card. */
  const move = (row: ProjectStatus, action: "next-deploy" | "everything-else") => {
    const project = ProjectId.make("p");
    const coordinator = ThreadId.make("coordinator");
    return Effect.map(
      decideStatusAction(
        {
          projects: [
            {
              id: project,
              deletedAt: null,
              assistant: { coordinatorThreadId: coordinator, statuses: [row] },
            },
          ],
          threads: [],
        } as unknown as OrchestrationReadModel,
        {
          type: "project.status.action",
          commandId: CommandId.make(action),
          projectId: project,
          coordinatorThreadId: coordinator,
          statusId: "release",
          version: row.updatedAt,
          action,
          taskId: TaskId.make("task"),
          createdAt: LATER,
        },
      ),
      (event) => (event as { payload: { status: ProjectStatus } }).payload.status,
    );
  };

  it.effect("gets its release back when the user moves it back, and keeps it otherwise", () =>
    Effect.gen(function* () {
      const back = yield* move(line(), "next-deploy");
      expect(back).toMatchObject(restored);
      expect(back).not.toHaveProperty("removedDeploy");
      const kept = yield* move(line(), "everything-else");
      expect(kept).toMatchObject({ nextDeploy: false, removedDeploy });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const save = (row: ProjectStatus, change: Record<string, unknown>) =>
    Effect.sync(() => upsert(change, [row]) as ProjectStatus);
  const out = {
    user: (row: ProjectStatus) => move(row, "everything-else"),
    coordinator: (row: ProjectStatus) => save(row, { nextDeploy: false }),
  };
  const back = {
    user: (row: ProjectStatus) => move(row, "next-deploy"),
    coordinator: (row: ProjectStatus) => save(row, { nextDeploy: true }),
  };
  for (const leaving of ["user", "coordinator"] as const)
    for (const returning of ["user", "coordinator"] as const)
      it.effect(`survives the ${leaving} moving it out and the ${returning} moving it back`, () =>
        Effect.gen(function* () {
          const { removedDeploy: _none, ...bare } = line();
          const moved = yield* out[leaving]({ ...bare, ...restored });
          expect(moved).toMatchObject({ nextDeploy: false, removedDeploy });
          // A phone or linked machine on an older version still reads the line.
          const older = Legacy.decodeStatus(moved);
          expect(older).toMatchObject({ id: "release", state: "working" });
          expect(older).not.toHaveProperty("removedDeploy");
          for (const key of ["deployVersion", "deployVersionExplicit"])
            expect(moved).not.toHaveProperty(key);
          const edited = yield* save(moved, { summary: "Nearly done" });
          const returned = yield* back[returning](edited);
          expect(returned).toMatchObject({ ...restored, summary: "Nearly done" });
          expect(returned).not.toHaveProperty("removedDeploy");
          // A version an older server filled in was never a choice worth keeping.
          const filled = yield* out[leaving]({ ...bare, nextDeploy: true, deployVersion: "1.2.3" });
          expect(filled).not.toHaveProperty("removedDeploy");
        }).pipe(Effect.provide(NodeServices.layer)),
      );
});
