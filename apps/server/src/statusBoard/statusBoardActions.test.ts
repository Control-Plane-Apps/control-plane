import { isStatusProgress, type ThreadId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";

import { boardRows } from "./boardRows.fixture.ts";
import {
  CLOSED_TITLE_MS,
  checkBoardActions,
  isSameWork,
  isSmallCheck,
  parseBoardActions,
  type NewAgentWork,
} from "./statusBoardActions.ts";

const agent = (id: string, title: string): NewAgentWork => ({
  agent: id as ThreadId,
  title,
  firstMessage: "",
  pullRequests: [],
});
const closedAt = Date.parse(boardRows.find((row) => row.id === "sidebar")!.dismissedAt!);
const check = (
  actions: unknown,
  newAgents: readonly NewAgentWork[],
  rows = boardRows,
  now = closedAt,
  pullRequests: ReadonlyMap<string, readonly string[]> = new Map(),
) => checkBoardActions({ actions: parseBoardActions(actions), rows, newAgents, now, pullRequests });

describe("reading the reply", () => {
  it("keeps good actions beside bad ones and tolerates case and wrappers", () => {
    expect(
      parseBoardActions([
        null,
        "link",
        { Action: "LINK", Agent: "a", ID: "[status:calendar]", x: 1 },
        { action: "link", agent: "a" },
        { action: "add", title: "No agent" },
        { action: "move", agent: "a", id: "calendar", to: "next-deploy", quote: "Move it" },
        { link: { agent: "b", id: "dark" } },
        { type: "ignore", agent: "c" },
      ]),
    ).toEqual([
      { action: "link", agent: "a", id: "calendar" },
      { action: "link", agent: "b", id: "dark" },
      { action: "ignore", agent: "c" },
    ]);
    for (const raw of [undefined, null, 1, "x", {}, { actions: 3 }])
      expect(parseBoardActions(raw)).toEqual([]);
  });
});

describe("placing new agents", () => {
  it("links, adds or ignores only the agents the server listed", () => {
    const { changes, ignored, skipped } = check(
      [
        { action: "add", agent: "a", title: "Keyboard shortcuts", summary: "Work has begun." },
        { action: "link", agent: "b", id: "calendar" },
        { action: "ignore", agent: "c" },
        { action: "link", agent: "stranger", id: "dark" },
        { action: "ignore", agent: "stranger" },
        { action: "add", agent: "stranger", title: "Bad" },
      ],
      [agent("a", "Keyboard shortcuts"), agent("b", "Fix link colors"), agent("c", "Look at it")],
    );
    expect(changes).toMatchObject([
      { statusId: "keyboard-shortcuts", track: { kind: "add", agents: ["a"] } },
      { statusId: "calendar", track: { kind: "link", agents: ["b"] } },
    ]);
    expect(ignored).toEqual(["c"]);
    expect(skipped).toHaveLength(3);
  });

  it("never picks a tab or a version for a new line", () => {
    const { changes } = check(
      [
        {
          action: "add",
          agent: "a",
          title: "Shortcuts",
          to: "next-deploy",
          deployVersion: "9.9.9",
        },
      ],
      [agent("a", "Shortcuts")],
    );
    expect(Object.keys(changes[0]!.track).sort()).toEqual([
      "agents",
      "kind",
      "reason",
      "summary",
      "title",
    ]);
  });

  it("joins the existing line on a near duplicate, in one reply too", () => {
    const { changes } = check(
      [
        { action: "add", agent: "a", title: "Dark modes" },
        { action: "add", agent: "b", title: "Keyboard shortcuts" },
        { action: "add", agent: "c", title: "Keyboard shortcut" },
      ],
      [agent("a", "Dark modes"), agent("b", "Keyboard shortcuts"), agent("c", "Keyboard shortcut")],
    );
    expect(changes).toMatchObject([
      { statusId: "dark", track: { kind: "link", agents: ["a"] } },
      { statusId: "keyboard-shortcuts", track: { kind: "add", agents: ["b", "c"] } },
    ]);
  });

  it.each(["Sidebar icon", "Login page refresh", "Weekly summary", "Pick a logo"])(
    "makes no copy of a closed, finished, scheduled or waiting line: %s",
    (title) =>
      expect(check([{ action: "add", agent: "a", title }], [agent("a", title)]).changes).toEqual(
        [],
      ),
  );

  it("lets new work carry the name of a line that closed over a week ago", () => {
    const add = [{ action: "add", agent: "a", title: "Sidebar icons" }];
    const fresh = agent("a", "Sidebar icons");
    const edge = closedAt + CLOSED_TITLE_MS;
    expect(check(add, [fresh], boardRows, edge).changes).toEqual([]);
    const rows = [...boardRows, { ...boardRows[9]!, id: "sidebar-icons" }];
    expect(check(add, [fresh], rows, edge + 1).changes).toMatchObject([
      { statusId: "sidebar-icons-2", expectedRevision: null, track: { kind: "add" } },
    ]);
  });

  it("knows closed work by its tag or pull request, however old", () => {
    const old = closedAt + 100 * CLOSED_TITLE_MS;
    const add = [{ action: "add", agent: "a", title: "Voice search" }];
    const voice = agent("a", "Voice search");
    const urls = new Map([["sidebar", ["pr"]]]);
    const tagged = { ...voice, firstMessage: "Continue. [status:sidebar@12]" };
    expect(check(add, [voice], boardRows, old, urls).changes).toHaveLength(1);
    expect(check(add, [tagged], boardRows, old).changes).toEqual([]);
    expect(check(add, [{ ...voice, pullRequests: ["pr"] }], boardRows, old, urls).changes).toEqual(
      [],
    );
  });

  it("sees the same work behind another name", () => {
    const renamed = { ...agent("a", "Manager: sidebar icons"), firstMessage: "Redraw the set." };
    expect(
      check([{ action: "add", agent: "a", title: "Redraw the set" }], [renamed]).changes,
    ).toEqual([]);
    const fresh = agent("a", "Manager: voice search");
    expect(check([{ action: "add", agent: "a", title: "x" }], [fresh]).changes).toMatchObject([
      { track: { title: "Voice search" } },
    ]);
  });

  it("links no agent to a closed, finished, scheduled, waiting or missing line", () => {
    for (const id of ["sidebar", "login", "weekly", "logo", "listing", "missing"])
      expect(check([{ action: "link", agent: "a", id }], [agent("a", "Work")]).changes, id).toEqual(
        [],
      );
  });

  it("gives an agent one line at most, and none when it has one", () => {
    const actions = [
      { action: "add", agent: "a", title: "Keyboard shortcuts" },
      { action: "add", agent: "a", title: "Keyboard" },
      { action: "link", agent: "a", id: "dark" },
    ];
    const agents = [agent("a", "Keyboard shortcuts")];
    expect(check(actions, agents).changes).toHaveLength(1);
    const rows = [{ ...boardRows[0]!, agents: ["a" as ThreadId] }, ...boardRows.slice(1)];
    expect(check(actions, agents, rows).changes).toEqual([]);
  });

  it("adds three lines at most for one reply", () => {
    const agents = ["Alpha", "Bravo", "Charlie", "Delta"].map((name) => agent(name, name));
    const actions = agents.map(({ title }) => ({ action: "add", agent: title, title }));
    expect(check(actions, agents).changes).toHaveLength(3);
  });

  it("keeps the agent's own words for the title and replaces text the user should not read", () => {
    for (const bad of ["", "It shipped.", "See #42.", "a\nb", "One. Two. Three."]) {
      const [change] = check(
        [{ action: "add", agent: "a", title: "Invented thing", summary: bad, reason: bad }],
        [agent("a", "Keyboard shortcuts")],
      ).changes;
      expect(change!.track).toMatchObject({
        title: "Keyboard shortcuts",
        summary: "An agent has started on this.",
        reason: "A new agent started this work.",
      });
      const { track } = change!;
      expect(track.kind === "add" && isStatusProgress(track.reason)).toBe(true);
    }
    const named = agent("a", "Fix #42");
    expect(check([{ action: "add", agent: "a", title: "Fix #42" }], [named]).changes).toEqual([]);
  });

  it("gives a check no line of its own, but may link it", () => {
    const checker = [agent("a", "Review the export")];
    const added = check([{ action: "add", agent: "a", title: "Review the export" }], checker);
    expect([added.changes, added.ignored]).toEqual([[], ["a"]]);
    expect(check([{ action: "link", agent: "a", id: "export" }], checker).changes).toHaveLength(1);
  });

  it.each([
    "manager: review export",
    "Code review: export",
    "Independent review of export",
    "Second review of export",
    "Double-check export",
    "Final checks for export",
    "Smoke test export",
    "Regression tests for export",
    "Testing export",
    "Verifying export",
    "Re-check export",
  ])("knows a check: %s", (title) => expect(isSmallCheck(title)).toBe(true));
  it.each(["Keyboard shortcuts", "Export to PDF", "Final polish for the header"])(
    "knows real work: %s",
    (title) => expect(isSmallCheck(title)).toBe(false),
  );

  it("tells different work apart", () => {
    expect(isSameWork("Calendar links", "Calendar link")).toBe(true);
    expect(isSameWork("Calender links", "Calendar links")).toBe(true);
    expect(isSameWork("Calendar links", "Calendar colors on the phone")).toBe(false);
    expect(isSameWork("Dark mode", "Focus mode")).toBe(false);
  });
});
