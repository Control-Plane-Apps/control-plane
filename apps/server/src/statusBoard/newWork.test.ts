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
import { CLOSED_TITLE_MS, type BoardTrackCommand } from "./statusBoardActions.ts";
import { boardRows } from "./boardRows.fixture.ts";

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

const closedAt = Date.parse(boardRows.find((row) => row.id === "sidebar")!.dismissedAt!);
const match = (input: NewWorkAgent, known: NewWorkBoard, now = closedAt) =>
  matchNewWork(input, known, now);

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
    expect(match(input, board())).toEqual(id ? { kind: "line", id } : { kind: "unknown" });
  });
  it("does nothing for work that matches a closed line, unless an open one matches too", () => {
    const held = { kind: "held" };
    expect(match(agent("a", "Sidebar icon"), board())).toEqual(held);
    expect(match(agent("a", "Go", { firstMessage: "[status:sidebar]" }), board())).toEqual(held);
    const closedPr = { rows: boardRows, pullRequests: new Map([["sidebar", [pr]]]) };
    expect(match(agent("a", "Fix it", { pullRequests: [pr] }), closedPr)).toEqual(held);
    const again = { ...boardRows[3]!, id: "sidebar-2", title: "Sidebar icons" };
    expect(match(agent("a", "Sidebar icons"), board([...boardRows, again]))).toEqual({
      kind: "line",
      id: "sidebar-2",
    });
  });
  it("forgets a closed line's title after a week, but not its tag or pull request", () => {
    const named = agent("a", "Sidebar icons");
    const edge = closedAt + CLOSED_TITLE_MS;
    expect(match(named, board(), edge)).toEqual({ kind: "held" });
    expect(match(named, board(), edge + 1)).toEqual({ kind: "unknown" });
    const old = closedAt + 100 * CLOSED_TITLE_MS;
    const tagged = agent("a", "Go", { firstMessage: "[status:sidebar]" });
    expect(match(tagged, board(), old)).toEqual({ kind: "held" });
    const closedPr = { rows: boardRows, pullRequests: new Map([["sidebar", [pr]]]) };
    expect(match(agent("a", "Go", { pullRequests: [pr] }), closedPr, old)).toEqual({
      kind: "held",
    });
  });
  it("holds an agent tagged for a line the app must not change", () => {
    expect(match(agent("a", "Dark mode", { firstMessage: "[status:logo]" }), board())).toEqual({
      kind: "held",
    });
  });
});

const setup = (
  agents: readonly NewWorkAgent[],
  options: { ask?: boolean; handled?: Set<string>; since?: number } = {},
) => {
  const sent: BoardTrackCommand[] = [];
  const state = { rows: boardRows, asks: 0, refuse: "", refused: 0 };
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
      command.track.agents.some((id) => id.startsWith(state.refuse || "none"))
        ? Effect.suspend(() => (state.refused++, Effect.fail("refused")))
        : Effect.sync(() => sent.push(command)),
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
      yield* work.apply(projectId, [{ action: "ignore", agent: "a" }]);
      expect(work.pending(projectId)).toEqual([]);
    }),
  );

  it.effect("keeps waiting without a model, and after a refused write", () =>
    Effect.gen(function* () {
      const { work, state, sent, seen } = setup([agent("a"), agent("b", "Dark mode")], {
        ask: false,
      });
      state.refuse = "b";
      yield* work.report(projectId, "a");
      yield* work.report(projectId, "b");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      expect(seen.size).toBe(0);
      state.refuse = "";
      yield* TestClock.adjust("1 minute");
      yield* work.sweep();
      expect(sent).toHaveLength(1);
      expect(work.pending(projectId)).toMatchObject([{ agent: "a" }]);
    }),
  );

  it.effect("places what the model answers once, on a board read again", () =>
    Effect.gen(function* () {
      const { work, sent, state, seen } = setup([
        agent("a", "Keyboard shortcuts"),
        agent("b", "Contrast fixes"),
        agent("c", "Voice search"),
      ]);
      const answer = [
        { action: "add", agent: "a", title: "Keyboard shortcuts" },
        { action: "link", agent: "b", id: "dark" },
        { action: "add", agent: "c", title: "Voice search" },
        { action: "move", id: "calendar", to: "everything-else", quote: "Drop Calendar links." },
      ];
      for (const id of ["a", "b", "c"]) yield* work.report(projectId, id);
      // Not listed for the model yet, so nothing it says about them counts.
      yield* work.apply(projectId, answer);
      expect(sent).toEqual([]);
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      // The coordinator linked one while the model worked.
      state.rows = boardRows.map((row) =>
        row.id === "search" ? { ...row, agents: [ThreadId.make("c")] } : row,
      );
      yield* work.apply(ProjectId.make("other"), answer);
      yield* work.apply(projectId, answer);
      yield* work.apply(projectId, answer);
      yield* work.apply(projectId, "nonsense");
      expect(sent).toMatchObject([
        { statusId: "keyboard-shortcuts", expectedRevision: null, track: { agents: ["a"] } },
        { statusId: "dark", track: { kind: "link", agents: ["b"] } },
      ]);
      expect(seen).toEqual(new Set(["a", "b"]));
      expect(sent.every((command) => command.commandId.startsWith("status-model:board:"))).toBe(
        true,
      );
    }),
  );

  it.effect("writes what the track decider accepts", () =>
    Effect.gen(function* () {
      const model = {
        projects: [
          {
            id: projectId,
            deletedAt: null,
            assistant: { coordinatorThreadId: "owner", statuses: boardRows },
          },
        ],
        threads: ["a", "b"].map((id) => ({ id, projectId, deletedAt: null })),
      } as unknown as OrchestrationReadModel;
      const saved: unknown[] = [];
      const agents = [agent("a", "Keyboard shortcuts"), agent("b", "Dark mode")];
      const work = makeNewWork({
        describe: (_project, id) => Effect.succeed(agents.find((entry) => entry.agent === id)),
        board: () => Effect.succeed(board()),
        dispatch: (command) =>
          decideStatusTrack(model, command as never).pipe(
            Effect.tap(({ payload }) =>
              Effect.sync(() => saved.push("status" in payload && payload.status)),
            ),
          ),
        ask: () => Effect.succeed(true),
        handled: { since: 0, has: () => false, add: () => Effect.void },
      });
      yield* work.report(projectId, "a");
      yield* work.report(projectId, "b");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      yield* work.apply(projectId, [{ action: "add", agent: "a", title: "Keyboard shortcuts" }]);
      expect(saved).toMatchObject([
        { id: "dark", nextDeploy: false, agents: ["b"] },
        { id: "keyboard-shortcuts", kind: "in-progress", agents: ["a"] },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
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

  const minutes = Effect.fnUntraced(function* (
    work: ReturnType<typeof setup>["work"],
    count: number,
  ) {
    for (let n = 0; n < count * 12; n++) {
      yield* TestClock.adjust("5 seconds");
      yield* work.sweep();
    }
  });

  it.effect("gives up after a few refused links, without holding back another agent", () =>
    Effect.gen(function* () {
      const { work, state, seen, sent } = setup([agent("a", "Dark mode"), agent("b", "Dark mode")]);
      state.refuse = "a";
      yield* work.report(projectId, "a");
      yield* work.report(projectId, "b");
      yield* minutes(work, 20);
      expect(state.refused).toBe(3);
      expect(sent).toMatchObject([{ statusId: "dark", track: { agents: ["b"] } }]);
      expect(seen).toEqual(new Set(["a", "b"]));
      state.refuse = "";
      yield* work.report(projectId, "a");
      yield* minutes(work, 5);
      expect(sent).toHaveLength(1);
    }),
  );

  it.effect("gives up after a few refused answers from the model", () =>
    Effect.gen(function* () {
      const { work, state, seen } = setup([agent("a", "Keyboard shortcuts")]);
      state.refuse = "a";
      yield* work.report(projectId, "a");
      yield* minutes(work, 1);
      for (let n = 0; n < 10; n++)
        yield* work.apply(projectId, [{ action: "add", agent: "a", title: "Keyboard shortcuts" }]);
      expect(state.refused).toBe(3);
      expect(seen).toEqual(new Set(["a"]));
      expect(work.pending(projectId)).toEqual([]);
    }),
  );

  it.effect("gives new work its own line although an old one had the name", () =>
    Effect.gen(function* () {
      const start = DateTime.formatIso(DateTime.makeUnsafe(closedAt + CLOSED_TITLE_MS + 1));
      const { work, sent } = setup([agent("a", "Sidebar icons", { startedAt: start })]);
      yield* TestClock.setTime(Date.parse(start));
      yield* work.report(projectId, "a");
      yield* TestClock.adjust(NEW_WORK_WAIT_MS);
      yield* work.sweep();
      yield* work.apply(projectId, [{ action: "add", agent: "a", title: "Sidebar icons" }]);
      expect(sent).toMatchObject([
        { statusId: "sidebar-icons", track: { kind: "add", title: "Sidebar icons" } },
      ]);
    }),
  );

  it.effect("leaves closed work closed, with no copy, whatever the model says", () =>
    Effect.gen(function* () {
      const agents = [
        agent("a", "Sidebar icons"),
        agent("b", "Manager: sidebar icon", { firstMessage: "Redraw them." }),
        agent("c", "Go", { firstMessage: "Continue. [status:sidebar]" }),
        agent("d", "Login page refresh", { firstMessage: "Polish the form." }),
      ];
      const { work, sent, state, seen } = setup(agents);
      for (const { agent: id } of agents) yield* work.report(projectId, id);
      yield* minutes(work, 1);
      // Only the finished line's namesake reaches the model. Closed ones do not.
      expect(work.pending(projectId).map(({ agent: id }) => id)).toEqual(["d"]);
      for (const { agent: id } of agents)
        for (const action of [
          { action: "link", id: "sidebar" },
          { action: "link", id: "login" },
          { action: "add", title: "Sidebar icons" },
          { action: "add", title: "Polish the form" },
        ])
          yield* work.apply(projectId, [{ ...action, agent: id }]);
      yield* minutes(work, 30);
      expect([sent, state.refused]).toEqual([[], 0]);
      expect(seen).toEqual(new Set(["a", "b", "c", "d"]));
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

it.layer(SqlitePersistenceMemory)("reading agents", (it) => {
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
