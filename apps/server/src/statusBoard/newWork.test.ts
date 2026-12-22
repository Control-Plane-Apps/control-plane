import {
  ProjectId,
  ThreadId,
  type OrchestrationReadModel,
  type ProjectStatus,
  type RemoteAgentRecord,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { decideStatusTrack } from "../orchestration/statusTrackDecider.ts";
import {
  NEW_WORK_MAX_AGE_MS,
  NEW_WORK_WAIT_MS,
  describeNewAgent,
  handledAgentsFile,
  linePullRequests,
  makeNewWork,
  matchNewWork,
  startedAgents,
  type HandledAgents,
  type NewWorkAgent,
  type NewWorkBoard,
} from "./newWork.ts";
import {
  applyBoardActions,
  readBoardHistory,
  type BoardTrackCommand,
} from "./statusBoardActions.ts";
import { boardRows } from "./statusBoardStatements.fixture.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const projectId = ProjectId.make("acme");
const pr = "https://github.com/acme/app/pull/1";
const agent = (
  id: string,
  title = "Something new",
  rest: Partial<NewWorkAgent> = {},
): NewWorkAgent => ({
  agent: ThreadId.make(id),
  title,
  firstMessage: "Please start.",
  startedAt: "1970-01-01T00:00:00.000Z",
  pullRequests: [],
  ...rest,
});
const board = (rows: readonly ProjectStatus[] = boardRows): NewWorkBoard => ({
  rows,
  pullRequests: new Map([["billing", [pr]]]),
});

describe("matching without a model", () => {
  it.each<[string, NewWorkAgent, unknown]>([
    ["a tag", agent("a", "Dark mode", { firstMessage: "Go. [status:calendar@123]" }), "calendar"],
    ["an exact title", agent("a", "Manager: dark  Mode"), "dark"],
    ["a shared pull request", agent("a", "Fix it", { pullRequests: [pr] }), "billing"],
    [
      "two tags, then the title",
      agent("a", "Dark mode", { firstMessage: "[status:calendar] [status:export]" }),
      "dark",
    ],
    ["an unknown tag", agent("a", "Other", { firstMessage: "[status:missing]" }), undefined],
    ["a similar title", agent("a", "Dark modes"), undefined],
    ["a finished line's title", agent("a", "Login page refresh"), undefined],
  ])("%s", (_name, input, id) => {
    expect(matchNewWork(input, board())).toEqual(id ? { kind: "line", id } : { kind: "unknown" });
  });
  it("does nothing for work that matches a closed line, unless an open one matches too", () => {
    const held = { kind: "held" };
    expect(matchNewWork(agent("a", "Sidebar icon"), board())).toEqual(held);
    expect(matchNewWork(agent("a", "Go", { firstMessage: "[status:sidebar]" }), board())).toEqual(
      held,
    );
    const closedPr = { rows: boardRows, pullRequests: new Map([["sidebar", [pr]]]) };
    expect(matchNewWork(agent("a", "Fix it", { pullRequests: [pr] }), closedPr)).toEqual(held);
    const again = { ...boardRows[3]!, id: "sidebar-2", title: "Sidebar icons" };
    expect(matchNewWork(agent("a", "Sidebar icons"), board([...boardRows, again]))).toEqual({
      kind: "line",
      id: "sidebar-2",
    });
  });
  it("holds an agent tagged for a line the app must not change", () => {
    expect(
      matchNewWork(agent("a", "Dark mode", { firstMessage: "[status:logo]" }), board()),
    ).toEqual({
      kind: "held",
    });
  });
});

const setup = (
  agents: readonly NewWorkAgent[],
  options: { ask?: boolean; handled?: Set<string>; since?: number } = {},
) => {
  const sent: BoardTrackCommand[] = [];
  const state = { rows: boardRows, asks: 0, refuse: false };
  const seen = options.handled ?? new Set<string>();
  const handled: HandledAgents = {
    since: options.since ?? 0,
    has: (id) => seen.has(id),
    add: (ids) => Effect.sync(() => ids.forEach((id) => seen.add(id))),
  };
  const work = makeNewWork({
    describe: (_project, id) => Effect.succeed(agents.find((entry) => entry.agent === id)),
    board: () => Effect.succeed(board(state.rows)),
    dispatch: (command) =>
      state.refuse ? Effect.fail("refused") : Effect.sync(() => sent.push(command)),
    ask: () => Effect.sync(() => (state.asks++, options.ask ?? true)),
    handled,
  });
  return { work, sent, state, seen };
};

describe("new work", () => {
  it.effect("waits for the coordinator, then links an exact match once", () =>
    Effect.gen(function* () {
      const { work, sent, seen } = setup([agent("a", "Dark mode")]);
      yield* work.report(projectId, "a");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS - 1);
      yield* work.sweep();
      expect(sent).toEqual([]);
      yield* TestClock.adjust(1);
      yield* work.sweep();
      yield* work.report(projectId, "a");
      yield* work.sweep();
      expect(sent).toMatchObject([
        {
          statusId: "dark",
          track: { kind: "link", agents: ["a"] },
          expectedRevision: boardRows[3]!.updatedAt,
        },
      ]);
      expect(seen).toEqual(new Set(["a"]));
    }),
  );

  it.effect("matches pull requests that linked machines report", () =>
    Effect.gen(function* () {
      const { work, sent, state } = setup([agent("a")]);
      state.rows = boardRows.map((row) =>
        row.id === "search" ? { ...row, agents: [ThreadId.make("remote")] } : row,
      );
      yield* work.report(projectId, "a");
      work.pullRequest("remote", "https://github.com/acme/app/pull/2");
      work.pullRequest("a", "https://github.com/acme/app/pull/2");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      expect(sent).toMatchObject([{ statusId: "search", track: { agents: ["a"] } }]);
    }),
  );

  it.effect("leaves an agent the coordinator linked, on any line", () =>
    Effect.gen(function* () {
      const { work, sent, state, seen } = setup([agent("a", "Dark mode")]);
      yield* work.report(projectId, "a");
      state.rows = boardRows.map((row) =>
        row.id === "sidebar" ? { ...row, agents: [ThreadId.make("a")] } : row,
      );
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      expect(sent).toEqual([]);
      expect(seen.has("a")).toBe(true);
    }),
  );

  it.effect("asks the model about the rest, a few times at most", () =>
    Effect.gen(function* () {
      const { work, state } = setup([agent("a")]);
      yield* work.report(projectId, "a");
      expect(work.pending(projectId)).toEqual([]);
      for (let n = 0; n < 300; n++) {
        yield* TestClock.adjust("5 seconds");
        yield* work.sweep();
      }
      expect(state.asks).toBe(3);
      expect(work.pending(projectId)).toEqual([
        { agent: "a", title: "Something new", firstMessage: "Please start." },
      ]);
      expect(work.pending(ProjectId.make("other"))).toEqual([]);
      yield* work.settle({ written: [], ignored: ["a"] });
      expect(work.pending(projectId)).toEqual([]);
    }),
  );

  it.effect("keeps waiting without a model, and after a refused write", () =>
    Effect.gen(function* () {
      const { work, state, sent, seen } = setup([agent("a"), agent("b", "Dark mode")], {
        ask: false,
      });
      state.refuse = true;
      yield* work.report(projectId, "a");
      yield* work.report(projectId, "b");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      expect(seen.size).toBe(0);
      state.refuse = false;
      yield* work.sweep();
      expect(sent).toHaveLength(1);
      expect(work.pending(projectId)).toMatchObject([{ agent: "a" }]);
    }),
  );

  it.effect("forgets an agent nobody placed in time, and asks seldom without a model", () =>
    Effect.gen(function* () {
      const { work, state } = setup([agent("a")], { ask: false });
      yield* work.report(projectId, "a");
      for (let n = 0; n < 720; n++) {
        yield* TestClock.adjust("5 seconds");
        yield* work.sweep();
      }
      expect(state.asks).toBeLessThan(31);
      expect(work.pending(projectId)).toEqual([]);
      yield* work.report(projectId, "a");
      yield* work.sweep();
      expect(work.pending(projectId)).toEqual([]);
    }),
  );

  it.effect("ignores agents from before the first run, or too old", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust(NEW_WORK_MAX_AGE_MS * 2);
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(NEW_WORK_MAX_AGE_MS * 2 - minutes * 60_000));
      const { work, sent } = setup(
        [
          agent("old", "Dark mode", { startedAt: minutesAgo(31) }),
          agent("before", "Dark mode", { startedAt: minutesAgo(20) }),
          agent("undated", "Dark mode", { startedAt: "" }),
          agent("new", "Dark mode", { startedAt: minutesAgo(5) }),
        ],
        { since: NEW_WORK_MAX_AGE_MS * 2 - 10 * 60_000 },
      );
      for (const id of ["old", "before", "undated", "new"]) yield* work.report(projectId, id);
      yield* work.sweep();
      expect(sent).toMatchObject([{ statusId: "dark", track: { agents: ["new"] } }]);
    }),
  );

  it.effect("does nothing for an agent handled before a restart, or one that is gone", () =>
    Effect.gen(function* () {
      const { work, sent, state } = setup([agent("a", "Dark mode")], { handled: new Set(["a"]) });
      yield* work.report(projectId, "a");
      yield* work.report(projectId, "gone");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      expect(sent).toEqual([]);
      expect(state.asks).toBe(0);
    }),
  );
});

it.layer(NodeServices.layer)("handled agents file", (it) => {
  it.effect("survives a restart and a damaged file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "handled.json");
      const first = yield* handledAgentsFile(file);
      yield* first.add(["a", "b"]);
      const second = yield* handledAgentsFile(file);
      expect([second.has("a"), second.has("b"), second.has("c")]).toEqual([true, true, false]);
      yield* fs.writeFileString(file, "{");
      yield* TestClock.adjust(1_000);
      const fresh = yield* handledAgentsFile(file);
      expect([first.since, second.since, fresh.since, fresh.has("a")]).toEqual([
        0,
        0,
        1_000,
        false,
      ]);
      yield* TestClock.adjust(1_000);
      expect((yield* handledAgentsFile(file)).since).toBe(1_000);
    }).pipe(Effect.scoped),
  );
});

it.layer(SqlitePersistenceMemory)("reading and writing", (it) => {
  const event = Effect.fnUntraced(function* (
    n: number,
    commandId: string,
    status: Partial<ProjectStatus> | null,
    occurredAt = `1970-01-01T00:0${n}:00.000Z`,
    project = projectId,
  ) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,
      event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES (${`${project}${n}`},'project',${project},${n},'project.status-updated',${occurredAt},${commandId},
      'server',${encodeJson({ projectId, statusId: "calendar", status })},'{}')`;
  });

  it.effect("reads edits and moves, then writes what the track decider accepts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* event(1, "mcp-status:1", { nextDeploy: false });
      yield* event(2, "status-model:x", { nextDeploy: false });
      yield* event(3, "status-model:board:x", { nextDeploy: true });
      yield* event(4, "server:answer", { nextDeploy: true });
      const history = yield* readBoardHistory(sql, projectId);
      expect([...history.edits]).toEqual([["calendar", "1970-01-01T00:01:00.000Z"]]);
      expect([...history.moves]).toEqual([
        ["calendar", { at: "1970-01-01T00:03:00.000Z", nextDeploy: true, byApp: true }],
      ]);

      const model = {
        projects: [
          {
            id: projectId,
            deletedAt: null,
            assistant: { coordinatorThreadId: "owner", statuses: boardRows },
          },
        ],
        threads: [{ id: "a", projectId, deletedAt: null }],
      } as unknown as OrchestrationReadModel;
      const saved: Array<ProjectStatus | null> = [];
      const quote = "Drop Calendar links from the next deploy.";
      const run = (at: string) =>
        applyBoardActions({
          projectId,
          actions: [
            {
              action: "move",
              id: "calendar",
              to: "everything-else",
              quote,
              reason: "It needs more work.",
            },
            { action: "add", agent: "a", title: "Keyboard shortcuts", summary: "", reason: "" },
            { action: "move", id: "logo", to: "everything-else", quote, reason: "" },
          ],
          evidence: [{ speaker: "user", text: quote, at }],
          rows: boardRows,
          newAgents: [agent("a", "Keyboard shortcuts")],
          sql,
          dispatch: (command) =>
            decideStatusTrack(model, command as never).pipe(
              Effect.tap((planned) =>
                Effect.sync(() => {
                  if ("status" in planned.payload)
                    saved.push(planned.payload.status as ProjectStatus | null);
                }),
              ),
            ),
        });
      yield* TestClock.adjust("10 minutes");
      // Older than the last move: only the agent's line is written.
      expect((yield* run("1970-01-01T00:02:30.000Z")).written.map((c) => c.statusId)).toEqual([
        "keyboard-shortcuts",
      ]);
      saved.length = 0;
      const { written } = yield* run("1970-01-01T00:05:00.000Z");
      expect(written.map((change) => change.statusId)).toEqual(["calendar", "keyboard-shortcuts"]);
      expect(saved).toMatchObject([
        { id: "calendar", nextDeploy: false },
        { id: "keyboard-shortcuts", nextDeploy: false, agents: ["a"] },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("says how far back it read on a busy board", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const busy = ProjectId.make("busy");
      const at = (n: number) => DateTime.formatIso(DateTime.makeUnsafe(n * 1_000));
      for (let n = 1; n <= 501; n++)
        yield* event(n, "server:fact", { nextDeploy: false }, at(n), busy);
      const history = yield* readBoardHistory(sql, busy);
      // The first event it read may have been a move, so it counts as an edit.
      expect(history.since).toBe(at(2));
      expect([...history.edits]).toEqual([["calendar", at(2)]]);
      expect(history.moves.size).toBe(0);
    }),
  );

  it.effect("describes only threads another thread started", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = yield* sql<{ name: string; notnull: number; dflt_value: string | null }>`
        PRAGMA table_info(projection_threads)`;
      const thread = Effect.fnUntraced(function* (id: string, creator: string | null) {
        const values: Record<string, unknown> = {
          thread_id: id,
          project_id: projectId,
          title: "Shortcuts",
          created_at: "2026-01-01T00:00:00.000Z",
          created_by_thread_id: creator,
        };
        const row = Object.fromEntries(
          columns.flatMap(({ name, notnull, dflt_value }) =>
            name in values
              ? [[name, values[name]]]
              : notnull && dflt_value === null
                ? [[name, "x"]]
                : [],
          ),
        );
        yield* sql`INSERT INTO projection_threads ${sql.insert(row as never)}`;
      });
      yield* thread("child", "owner");
      yield* thread("grandchild", "child");
      yield* thread("chat", null);
      yield* sql`INSERT INTO projection_thread_messages(message_id,thread_id,role,text,is_streaming,created_at,updated_at)
        VALUES ('m','child','user','Do it [status:dark]',0,'2026-01-01','2026-01-01')`;
      yield* sql`INSERT INTO projection_thread_pull_requests(thread_id,host,repository,number,url,source,linked_at)
        VALUES ('child','github.com','acme/app',1,${pr},'agent','2026-01-01')`;
      expect(yield* describeNewAgent(sql, [], projectId, "child")).toMatchObject({
        title: "Shortcuts",
        firstMessage: "Do it [status:dark]",
        pullRequests: [pr],
      });
      expect(yield* describeNewAgent(sql, [], projectId, "chat")).toBeUndefined();
      expect(yield* describeNewAgent(sql, [], ProjectId.make("other"), "child")).toBeUndefined();
      const linked = (threadId: string, rest: object = {}) =>
        ({
          threadId,
          homeProjectId: projectId,
          creatorThreadId: "owner",
          state: "open",
          createdAt: "2026-01-02T00:00:00.000Z",
          ...rest,
        }) as unknown as RemoteAgentRecord;
      const records = [
        linked("remote"),
        linked("worker", { creatorThreadId: "remote" }),
        linked("elsewhere", { homeProjectId: "other" }),
        linked("lost", { state: "lost" }),
        linked("early", { createdAt: "2025-01-01T00:00:00.000Z" }),
      ];
      const started = (since: string) => startedAgents(sql, records, projectId, "owner", since);
      expect(yield* started("2025-12-31T00:00:00.000Z")).toEqual(["child", "remote"]);
      expect(yield* started("2026-01-01T12:00:00.000Z")).toEqual(["remote"]);
      const rows = [{ ...boardRows[0]!, agents: [ThreadId.make("child")] }];
      expect([...(yield* linePullRequests(sql, rows))]).toEqual([["calendar", [pr]]]);
    }),
  );
});
