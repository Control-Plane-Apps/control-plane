import {
  ClientOrchestrationCommand,
  CommandId,
  OrchestrationCommand,
  ProjectId,
  ProjectStatusUpdatedPayload,
  ThreadId,
  type OrchestrationReadModel,
  type ProjectAssistant,
  type ProjectStatus,
  type ProjectStatusTrack,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Legacy from "../reach/status139.fixture.ts";
import { withStatus } from "./statusDecider.ts";
import { decideStatusTrack, statusTrackAgents } from "./statusTrackDecider.ts";

const before = "2026-12-21T00:00:00.000Z";
const now = "2026-12-21T01:00:00.000Z";
const projectId = ProjectId.make("acme");
const owner = ThreadId.make("owner");
const agent = (n: number) => ThreadId.make(`agent-${n}`);
const line: ProjectStatus = {
  id: "ship",
  title: "Ship",
  summary: "Building",
  state: "working",
  kind: "in-progress",
  kindSince: before,
  updatedAt: before,
};
const question = { question: "Ship?", recommendation: "Yes", answer: "Yes", openedAt: before };

const model = (
  statuses: readonly ProjectStatus[],
  assistant: Partial<ProjectAssistant> = {},
  deletedAt: string | null = null,
) =>
  ({
    projects: [
      {
        id: projectId,
        deletedAt,
        assistant: { coordinatorThreadId: owner, statuses, ...assistant },
      },
    ],
    threads: [
      ...Array.from({ length: 12 }, (_, n) => ({ id: agent(n), projectId, deletedAt: null })),
      { id: "elsewhere", projectId: "other", deletedAt: null },
    ],
  }) as unknown as OrchestrationReadModel;

const command = (
  track: ProjectStatusTrack,
  expectedRevision: string | null = track.kind === "add" ? null : before,
  statusId = "ship",
) => ({
  type: "project.status.track" as const,
  commandId: CommandId.make("track"),
  projectId,
  statusId,
  createdAt: now,
  expectedRevision,
  track,
});
const add = (fields: Partial<Extract<ProjectStatusTrack, { kind: "add" }>> = {}) =>
  ({
    kind: "add",
    title: "New work",
    summary: "Started",
    nextDeploy: false,
    agents: [agent(1)],
    reason: "An agent started this.",
    ...fields,
  }) as const;
const link = { kind: "link", agents: [agent(1)] } as const;
const move = (nextDeploy: boolean) =>
  ({ kind: "move", nextDeploy, reason: "This belongs in the next release." }) as const;
const fact = { kind: "fact", text: "The pull request is merged." } as const;

const run = (
  read: OrchestrationReadModel,
  input: ReturnType<typeof command>,
  placements?: Parameters<typeof decideStatusTrack>[2],
  restorable?: boolean,
) =>
  decideStatusTrack(read, input, placements, restorable).pipe(
    Effect.map((event) => {
      const payload = event.payload as typeof ProjectStatusUpdatedPayload.Type;
      if (!payload.status) throw new Error("Expected a Status event");
      return { ...payload, status: payload.status };
    }),
    Effect.provide(NodeServices.layer),
  );
const refusal = (...args: Parameters<typeof run>) =>
  run(...args).pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  );

const decodeClient = Schema.decodeUnknownOption(ClientOrchestrationCommand);
const decodeAny = Schema.decodeUnknownOption(OrchestrationCommand);

it("cannot be sent by a client, and decodes as a server command", () => {
  for (const track of [fact, link, add(), move(true)]) {
    const wire = command(track);
    expect(decodeClient(wire)._tag).toBe("None");
    expect(decodeAny(wire)._tag).toBe("Some");
  }
  expect(statusTrackAgents(command(link))).toEqual([agent(1)]);
  expect(statusTrackAgents(command(fact))).toEqual([]);
});

it.effect("adds a fact without changing any kind of line, whatever its revision", () =>
  Effect.gen(function* () {
    const lines: ProjectStatus[] = [
      line,
      { ...line, kind: "decide", state: "needs-you", decision: question, questions: [question] },
      { ...line, kind: "your-move", state: "needs-you", action: "Sign in" },
      { ...line, kind: "done", state: "done", nextDeploy: true, deployVersion: "2.0.0" },
      { ...line, kind: "done", state: "done", dismissedAt: before },
    ];
    for (const stored of lines) {
      const next = yield* run(model([stored]), command(fact, "2020-01-01T00:00:00.000Z"));
      expect(next.status).toEqual(stored);
      expect(next.update).toEqual({ actor: "status-model", at: now, text: fact.text });
    }
  }),
);

it.effect("refuses text the board would hide", () =>
  Effect.gen(function* () {
    for (const text of ["PR #12 is merged.", "Version 2.0.1 is out.", "One. Two. Three."])
      expect(yield* refusal(model([line]), command({ kind: "fact", text }))).toContain("plain");
  }),
);

it.effect("refuses link and move on stale and hidden lines", () =>
  Effect.gen(function* () {
    for (const track of [link, move(true)]) {
      const check = (stored: ProjectStatus) => refusal(model([stored]), command(track));
      expect(yield* refusal(model([line]), command(track, now))).toContain("changed");
      expect(yield* refusal(model([line]), command(track, null))).toContain("changed");
      expect(yield* check({ ...line, dismissedAt: before })).toContain("no longer on the board");
      expect(yield* check({ ...line, scheduleId: "daily" })).toContain("schedule");
      expect(yield* refusal(model([]), command(track))).toContain("no workstream");
    }
    expect(yield* refusal(model([{ ...line, scheduleId: "daily" }]), command(fact))).toContain(
      "schedule",
    );
  }),
);

it.effect("links nothing to a waiting or done line, and moves one without touching the rest", () =>
  Effect.gen(function* () {
    const decide: ProjectStatus = {
      ...line,
      kind: "decide",
      state: "needs-you",
      decision: question,
    };
    const done: ProjectStatus = { ...line, kind: "done", state: "done", doneAt: before };
    const lines: [ProjectStatus, string][] = [
      [decide, "waits on the user"],
      [{ ...decide, questions: [question] }, "waits on the user"],
      [{ ...line, kind: "your-move", state: "needs-you", action: "Sign in" }, "waits on the user"],
      [done, "done"],
    ];
    for (const [stored, reason] of lines) {
      expect(yield* refusal(model([stored]), command(link))).toContain(reason);
      const { status } = yield* run(model([stored]), command(move(true)));
      expect(status).toEqual({
        ...stored,
        nextDeploy: true,
        updatedAt: status.updatedAt,
      });
      expect(status.updatedAt > stored.updatedAt).toBe(true);
    }
  }),
);

it.effect("refuses every write to an archived, moved, deleted or global board", () =>
  Effect.gen(function* () {
    for (const track of [fact, link, add(), move(true)]) {
      const input = command(track, undefined, track.kind === "add" ? "new" : "ship");
      const boards = [
        model([line], { archivedAt: before }),
        model([line], { retiredAt: before }),
        model([line], { scope: "global" }),
        model([line], {}, before),
      ];
      for (const board of boards)
        expect(yield* refusal(board, input)).toContain("no active Status board");
    }
  }),
);

it.effect("links agents without touching the rest of the line", () =>
  Effect.gen(function* () {
    const stored = { ...line, agents: [ThreadId.make("gone")], pinned: true };
    const next = yield* run(model([stored]), command(link));
    expect(next.status).toEqual({
      ...stored,
      agents: [ThreadId.make("gone"), agent(1)],
      updatedAt: now,
    });
    expect(next.update).toBeUndefined();
    expect(yield* refusal(model([{ ...line, agents: [agent(1)] }]), command(link))).toContain(
      "already",
    );
    const full = { ...line, agents: Array.from({ length: 8 }, (_, n) => agent(n + 2)) };
    expect(yield* refusal(model([full]), command(link))).toContain("at most 8");
    for (const id of ["elsewhere", "missing"])
      expect(
        yield* refusal(model([line]), command({ kind: "link", agents: [ThreadId.make(id)] })),
      ).toContain("not a thread in this Project");
  }),
);

it.effect("links a verified agent on another machine only", () =>
  Effect.gen(function* () {
    const remote = ThreadId.make("remote");
    const input = command({ kind: "link", agents: [remote] });
    const placement = { threadId: remote, homeProjectId: projectId, state: "open" as const };
    const next = yield* run(model([line]), input, [{ ...placement, statusOwnerId: owner }]);
    expect(next.status.agents).toEqual([remote]);
    expect(yield* refusal(model([line]), input, [{ ...placement, statusOwnerId: null }])).toContain(
      "not a thread",
    );
  }),
);

it.effect("adds a line once, without any release target", () =>
  Effect.gen(function* () {
    const next = yield* run(model([line]), command(add({ nextDeploy: true }), null, "new"));
    expect(next.status).toMatchObject({
      id: "new",
      kind: "in-progress",
      nextDeploy: true,
      agents: [agent(1)],
    });
    // Another Project must never inherit this app's own version.
    expect(next.status).not.toHaveProperty("deployVersion");
    expect(next.status).not.toHaveProperty("deployVersionExplicit");
    expect(next.update?.text).toBe("An agent started this.");
    expect(yield* refusal(model([line]), command(add()))).toContain("already a workstream");
    expect(yield* refusal(model([line]), command(add(), before, "new"))).toContain("revision");
    expect(yield* refusal(model([line]), command(add({ title: "Ship" }), null, "new"))).toContain(
      "already titled",
    );
    const agents = Array.from({ length: 9 }, (_, n) => agent(n));
    expect(yield* refusal(model([line]), command(add({ agents }), null, "new"))).toContain(
      "at most 8",
    );
  }),
);

it.effect("restores the release a coordinator named when a line moves out and back", () =>
  Effect.gen(function* () {
    const stored: ProjectStatus = {
      ...line,
      nextDeploy: true,
      deployVersion: "4.2.0",
      deployVersionExplicit: true,
    };
    const out = (yield* run(model([stored]), command(move(false)))).status;
    expect(out).not.toHaveProperty("deployVersion");
    expect(out).not.toHaveProperty("deployVersionExplicit");
    const back = yield* run(model([out]), command(move(true), out.updatedAt));
    expect(back.status).toEqual({ ...stored, updatedAt: back.status.updatedAt });
    expect(back.update?.text).toBe("This belongs in the next release.");
    // Neither comes back once that release is out.
    const late = yield* run(model([out]), command(move(true), out.updatedAt), [], false);
    expect(late.status).toEqual({ ...line, nextDeploy: true, updatedAt: late.status.updatedAt });
    // A phone or linked machine on an older version reads the moved line and keeps its history.
    expect(Legacy.decodeStatus(out)).toMatchObject({ id: "ship", title: "Ship" });
    expect(Legacy.decodeStatus(out)).not.toHaveProperty("removedDeploy");

    // A release no coordinator named, left by an older server, does not come back.
    const { deployVersionExplicit: _explicit, ...automatic } = stored;
    const left = (yield* run(model([automatic]), command(move(false)))).status;
    const again = (yield* run(model([left]), command(move(true), left.updatedAt))).status;
    expect(again).not.toHaveProperty("deployVersion");
  }),
);

it.effect("never puts an agent on a second line", () =>
  Effect.gen(function* () {
    const other: ProjectStatus = { ...line, id: "other", title: "Other", agents: [agent(1)] };
    expect(yield* refusal(model([line, other]), command(link))).toContain("already on another");
    expect(yield* refusal(model([other]), command(add(), null, "new"))).toContain(
      "already on another",
    );
    // A line that left the board no longer holds its agents.
    const gone = { ...other, dismissedAt: before };
    expect((yield* run(model([line, gone]), command(link))).status.agents).toEqual([agent(1)]);
  }),
);

it.effect("moves a line in with no target, and refuses a move that changes nothing", () =>
  Effect.gen(function* () {
    const { status } = yield* run(model([line]), command(move(true)));
    expect(status.nextDeploy).toBe(true);
    expect(status).not.toHaveProperty("deployVersion");
    expect(withStatus({ coordinatorThreadId: owner }, "ship", status).statuses).toEqual([status]);
    expect(yield* refusal(model([line]), command(move(false)))).toContain("already on that tab");
    const outcomes = ["Built", "Checked", "Written"].map((label) => ({ label, complete: false }));
    expect(yield* refusal(model([{ ...line, outcomes }]), command(move(true)))).toContain(
      "outcomes must end with",
    );
  }),
);
