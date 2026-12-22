import { isStatusProgress, type ProjectStatus, type ThreadId } from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  checkBoardActions,
  isSameWork,
  parseBoardActions,
  type BoardEvidence,
  type BoardHistory,
  type NewAgent,
  type Tab,
} from "./statusBoardActions.ts";
import { boardRows, statements } from "./statusBoardStatements.fixture.ts";

const empty: BoardHistory = { edits: new Map(), moves: new Map() };
const at = (minute: number) => `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
const user = (text: string, minute = 5): BoardEvidence => ({
  speaker: "user",
  text,
  at: at(minute),
});

/** The worst model possible: every line, both tabs, quoting every message and sentence. */
function everything(evidence: readonly BoardEvidence[], rows = boardRows) {
  const quotes = evidence.flatMap(({ text }) => {
    const body = text.replace(/^Re: [^\n]+\n\n/, "");
    return [body, ...body.split(/(?<=[.!?])\s+|\n+/)];
  });
  return rows.flatMap((row) =>
    (["next-deploy", "everything-else"] as Tab[]).flatMap((to) =>
      quotes.map((quote) => ({
        action: "move",
        id: row.id,
        to,
        quote,
        reason: "It was asked for.",
      })),
    ),
  );
}
function moved(
  evidence: readonly BoardEvidence[],
  history = empty,
  extra: Partial<Parameters<typeof checkBoardActions>[0]> = {},
) {
  // Judged one at a time, so no early success can hide a wrong one.
  const found = new Set<string>();
  for (const action of everything([...evidence, ...(extra.newer ?? [])])) {
    const { changes } = checkBoardActions({
      actions: parseBoardActions([action]),
      evidence,
      rows: boardRows,
      history,
      ...extra,
    });
    for (const change of changes)
      if (change.track.kind === "move")
        found.add(`${change.statusId}:${change.track.nextDeploy ? "next" : "else"}`);
  }
  return [...found].sort();
}

describe("board statements", () => {
  it.each(statements)("$group: $text", ({ text, speaker, answers, moves }) => {
    expect(moved([{ speaker, text, at: at(5), answers }])).toEqual([...moves].sort());
  });

  it("does nothing for the same words from an agent", () => {
    for (const { text } of statements)
      expect(moved([{ speaker: "agent", text, at: at(5) }]), text).toEqual([]);
  });

  // Every clear statement, wrapped in words that make it unclear.
  it.each<[string, (text: string) => string]>([
    ["if", (text) => `If it slips, ${text}`],
    ["should we", (text) => `Should we ${text}`],
    ["do not", (text) => `Don't ${text}`],
    ["please do not", (text) => `Please do not ${text}`],
    ["could", (text) => `We could ${text}`],
    ["question", (text) => text.replace(/[.!]?$/, "?")],
    ["maybe", (text) => `Maybe ${text}`],
    ["said", (text) => `Sam said: ${text}`],
    ["quoted", (text) => `The note says "${text}"`],
    ["quote block", (text) => `> ${text.replaceAll("\n", "\n> ")}`],
    ["unless", (text) => text.replace(/[.!]?$/, " unless it passes.")],
    ["or not", (text) => text.replace(/[.!]?$/, " or not.")],
    ["taken back", (text) => `${text} Actually, scratch that.`],
    ["taken back on a new line", (text) => `${text}\nWait, hold on.`],
    ["idea", (text) => `Just an idea: ${text}`],
    ["asked first", (text) => `Here are the options.\n- ${text}`],
  ])("a wrapped statement does nothing: %s", (_name, wrap) => {
    for (const { text, speaker, moves } of statements)
      if (moves.length && !/\n|\. ./.test(text))
        expect(moved([{ speaker, text: wrap(text), at: at(5) }]), wrap(text)).toEqual([]);
  });

  it.each([
    "If it slips\ndrop Calendar links from the next deploy",
    "Here are the options.\n- Move Dark mode to the next deploy\n- Drop Calendar links from the next deploy",
    "Please don't\ndrop Calendar links",
  ])("reads across lines: %s", (text) => expect(moved([user(text)])).toEqual([]));

  it("does nothing when the message was cut", () => {
    expect(
      moved([{ ...user("Drop Calendar links from the next deploy."), truncated: true }]),
    ).toEqual([]);
  });
});

describe("evidence order", () => {
  const drop = user("Drop Calendar links from the next deploy.");
  it("ignores a message older than the last edit or move", () => {
    const edits = new Map([["calendar", at(6)]]);
    expect(moved([drop], { ...empty, edits })).toEqual([]);
    expect(moved([drop], { ...empty, edits: new Map([["calendar", at(5)]]) })).toEqual([]);
    expect(moved([drop], { ...empty, edits: new Map([["calendar", at(4)]]) })).toEqual([
      "calendar:else",
    ]);
    const moves = new Map([["calendar", { at: at(6), nextDeploy: true, byApp: true }]]);
    expect(moved([drop], { ...empty, moves })).toEqual([]);
  });

  it.each([
    "Actually, leave it.",
    "Wait, no.",
    "Never mind",
    "Should Calendar links stay?",
    "Don't touch Calendar links.",
    "Put Calendar links in the next deploy.",
    "undo that",
  ])("a later message stops an earlier one: %s", (text) => {
    expect(moved([drop, user(text, 6)])).toEqual([]);
    expect(moved([drop], empty, { newer: [user(text, 6)] })).toEqual([]);
  });

  it("an agent's later message stops nothing", () => {
    expect(
      moved([drop, { speaker: "agent", text: "Wait, Calendar links should stay.", at: at(6) }]),
    ).toEqual(["calendar:else"]);
  });

  it("the latest of two opposite messages wins", () => {
    expect(
      moved([
        user("Pull Dark mode into the next deploy.", 4),
        user("Drop Calendar links from the next deploy.", 5),
        user("Move Dark mode to everything else.", 6),
      ]),
    ).toEqual(["calendar:else"]);
  });
});

describe("undo", () => {
  const history = (minute: number, byApp = true): BoardHistory => ({
    ...empty,
    moves: new Map([["dark", { at: at(minute), nextDeploy: false, byApp }]]),
  });
  it.each(["Undo that.", "Put it back.", "undo that please", "Move it back"])(
    "returns the line the app just moved: %s",
    (text) => {
      expect(moved([user(text)], history(3))).toEqual(["dark:next"]);
      expect(moved([user(text)])).toEqual([]);
      expect(moved([user(text)], history(6))).toEqual([]);
      expect(moved([user(text, 20)], history(3))).toEqual([]);
      expect(moved([user(text)], history(3, false))).toEqual([]);
      expect(moved([{ ...user(text), speaker: "coordinator" }], history(3))).toEqual([]);
    },
  );
  it("does nothing when two lines just moved", () => {
    const moves = new Map([
      ["dark", { at: at(3), nextDeploy: false, byApp: true }],
      ["billing", { at: at(3), nextDeploy: false, byApp: true }],
    ]);
    expect(moved([user("Undo that.")], { ...empty, moves })).toEqual([]);
    expect(moved([user("Put Dark mode back.")], { ...empty, moves })).toEqual(["dark:next"]);
  });
  it.each(["Should we undo that?", "Don't undo that.", "Undo the login change.", "Revert that."])(
    "does nothing: %s",
    (text) => expect(moved([user(text)], history(3))).toEqual([]),
  );
});

describe("reading the reply", () => {
  it("keeps good actions beside bad ones and tolerates case and wrappers", () => {
    expect(
      parseBoardActions([
        null,
        "move",
        {
          Action: "MOVE",
          ID: "[status:calendar]",
          To: "Next Deploy",
          Quote: "q",
          Reason: "r",
          x: 1,
        },
        { action: "move", id: "calendar", to: "somewhere", quote: "q" },
        { move: { id: "dark", to: "everything_else", quote: "q", reason: "r" } },
        { type: "ignore", agent: "a" },
      ]),
    ).toEqual([
      { action: "move", id: "calendar", to: "next-deploy", quote: "q", reason: "r" },
      { action: "move", id: "dark", to: "everything-else", quote: "q", reason: "r" },
      { action: "ignore", agent: "a" },
    ]);
    for (const raw of [undefined, null, 1, "x", {}, { actions: 3 }])
      expect(parseBoardActions(raw)).toEqual([]);
  });

  it("replaces a reason the user should not read", () => {
    const reason = (value: string, speaker: BoardEvidence["speaker"] = "user") =>
      checkBoardActions({
        actions: parseBoardActions([
          {
            action: "move",
            id: "calendar",
            to: "everything-else",
            quote: "Calendar links",
            reason: value,
          },
        ]),
        evidence: [
          speaker === "user"
            ? user("Drop Calendar links from the next deploy.")
            : { speaker, text: "I dropped Calendar links from the next deploy.", at: at(5) },
        ],
        rows: boardRows,
        history: empty,
      }).changes[0]?.track;
    expect(reason("It needs more review.")).toMatchObject({ reason: "It needs more review." });
    for (const bad of [
      "",
      "Calendar links shipped.",
      "See #42.",
      "Agent id: 7",
      "a\nb",
      "It waits for 1.2.3.",
      "It has 12 tests left.",
      "It is late. It needs work. It can wait.",
    ]) {
      const [you, coordinator] = [reason(bad), reason(bad, "coordinator")];
      expect(you).toMatchObject({ reason: "Moved out of the next deploy as you asked." });
      expect(coordinator).toMatchObject({
        reason: "Moved out of the next deploy as the coordinator asked.",
      });
      for (const track of [you, coordinator])
        expect(track && "reason" in track && isStatusProgress(track.reason)).toBe(true);
    }
  });

  it("moves finished and waiting lines but links no agent to them", () => {
    const agent = "new-agent" as ThreadId;
    for (const id of ["login", "logo", "listing", "sidebar", "weekly"])
      expect(
        checkBoardActions({
          actions: parseBoardActions([{ action: "link", agent, id }]),
          evidence: [],
          rows: boardRows,
          history: empty,
          newAgents: [{ agent, title: "Some work", firstMessage: "Do some work." }],
        }).changes,
        id,
      ).toEqual([]);
  });

  it("picks no line when a finished one and an open one share the words", () => {
    const rows = [...boardRows, { ...boardRows[3]!, id: "login-2", title: "Login speed" }];
    expect(moved([user("Drop the login work from the next deploy.")], empty, { rows })).toEqual([]);
  });
});

describe("new lines", () => {
  const add = (text: string, title: string, speaker: BoardEvidence["speaker"] = "user") =>
    checkBoardActions({
      actions: parseBoardActions([
        { action: "add", title, summary: "Shipped.", to: "next-deploy", quote: text, reason: "" },
      ]),
      evidence: [{ speaker, text, at: at(5) }],
      rows: boardRows,
      history: empty,
    }).changes;
  it.each([
    ["Add a line for keyboard shortcuts.", "Keyboard shortcuts", false],
    ["Add keyboard shortcuts to the next deploy.", "Keyboard shortcuts", true],
    ["Put keyboard shortcuts on the board", "Keyboard shortcuts", false],
    ["Add a line for keyboard shortcuts.", "Something the model invented", false],
  ])("%s", (text, title, nextDeploy) => {
    expect(add(text, title)).toMatchObject([
      {
        statusId: "keyboard-shortcuts",
        expectedRevision: null,
        track: {
          kind: "add",
          title: "Keyboard shortcuts",
          summary: "Added to the board.",
          nextDeploy,
        },
      },
    ]);
  });
  it.each([
    "Should we add a line for keyboard shortcuts?",
    "Don't add a line for keyboard shortcuts.",
    "We could add keyboard shortcuts to the next deploy.",
    "Sam said to add a line for keyboard shortcuts.",
    "Add a line for keyboard shortcuts. Actually, no.",
    "Keyboard shortcuts feel slow.",
    "Add it to the board.",
    "Add a line for issue #42.",
  ])("adds nothing: %s", (text) => expect(add(text, "Keyboard shortcuts")).toEqual([]));
  it("adds nothing for an agent", () => {
    expect(add("Add a line for keyboard shortcuts.", "Keyboard shortcuts", "agent")).toEqual([]);
  });
  it.each(["dark modes", "calendar link", "the login page refresh", "PDF export"])(
    "refuses a near duplicate: %s",
    (name) => expect(add(`Add a line for ${name}.`, name)).toEqual([]),
  );
  it("brings closed work back only as a new line somebody asks for", () => {
    const request = "Add a new line for sidebar icons.";
    expect(add(request, "Sidebar icons")).toMatchObject([
      {
        statusId: "sidebar-icons",
        expectedRevision: null,
        track: { kind: "add", nextDeploy: false },
      },
    ]);
    expect(add(request, "Sidebar icons", "agent")).toEqual([]);
    for (const text of [
      "Add sidebar icons to the next deploy.",
      "Should we add a new line for sidebar icons?",
      "Reopen Sidebar icons.",
      "Move Sidebar icons to the next deploy.",
    ])
      expect(add(text, "Sidebar icons"), text).toEqual([]);
    // Finished but still on the board: that line is the one to use.
    expect(add("Add a new line for login page refresh.", "Login page refresh")).toEqual([]);
  });
  it("never sets a version, even when the quote names one", () => {
    for (const text of [
      "Move Dark mode to 0.0.144.",
      "Move Dark mode to the next deploy, 0.0.144.",
      "Move Dark mode to the next deploy.",
      "Add a line for version 0.0.144 notes to the next deploy.",
    ]) {
      const { changes } = checkBoardActions({
        actions: parseBoardActions([
          { action: "move", id: "dark", to: "next-deploy", quote: text, deployVersion: "0.0.144" },
          { action: "add", title: "Notes", quote: text, deployVersion: "0.0.144" },
        ]),
        evidence: [user(text)],
        rows: boardRows,
        history: empty,
      });
      for (const { track } of changes) expect(Object.keys(track)).not.toContain("deployVersion");
    }
  });
  it("tells different work apart", () => {
    expect(isSameWork("Calendar links", "Calendar link")).toBe(true);
    expect(isSameWork("Calender links", "Calendar links")).toBe(true);
    expect(isSameWork("Calendar links", "Calendar colors on the phone")).toBe(false);
    expect(isSameWork("Dark mode", "Focus mode")).toBe(false);
  });
});

describe("new agents", () => {
  const agent = (id: string, title: string): NewAgent => ({
    agent: id as ThreadId,
    title,
    firstMessage: "",
  });
  const check = (actions: unknown, newAgents: readonly NewAgent[], rows = boardRows) =>
    checkBoardActions({
      actions: parseBoardActions(actions),
      evidence: [],
      rows,
      history: empty,
      newAgents,
    });
  it("links, adds or ignores only the agents the server listed", () => {
    const agents = [
      agent("a", "Keyboard shortcuts"),
      agent("b", "Fix link colors"),
      agent("c", "Review it"),
    ];
    const result = check(
      [
        {
          action: "add",
          agent: "a",
          title: "Keyboard shortcuts",
          summary: "Work has started here.",
        },
        { action: "link", agent: "b", id: "calendar" },
        { action: "ignore", agent: "c" },
        { action: "link", agent: "stranger", id: "dark" },
        { action: "ignore", agent: "stranger" },
        { action: "add", agent: "stranger", title: "Bad" },
      ],
      agents,
    );
    expect(result.changes).toMatchObject([
      { statusId: "keyboard-shortcuts", track: { kind: "add", agents: ["a"], nextDeploy: false } },
      { statusId: "calendar", track: { kind: "link", agents: ["b"] } },
    ]);
    expect(result.ignored).toEqual(["c"]);
    expect(result.skipped).toHaveLength(3);
  });
  it("joins the existing line on a near duplicate and never gives a check its own", () => {
    const result = check(
      [
        { action: "add", agent: "a", title: "Dark modes" },
        { action: "add", agent: "b", title: "Review the export" },
      ],
      [agent("a", "Dark modes"), agent("b", "Review the export")],
    );
    expect(result.changes).toMatchObject([
      { statusId: "dark", track: { kind: "link", agents: ["a"] } },
    ]);
    expect(result.ignored).toEqual(["b"]);
  });
  it("never links to a line that is finished, scheduled or waiting on the user", () => {
    for (const id of ["login", "sidebar", "weekly", "logo", "missing"])
      expect(check([{ action: "link", agent: "a", id }], [agent("a", "Work")]).changes).toEqual([]);
  });
});

it("leaves the rows it reads untouched", () => {
  const before = JSON.stringify(boardRows);
  moved([user("Drop Calendar links from the next deploy.")]);
  expect(JSON.stringify(boardRows satisfies ProjectStatus[])).toBe(before);
});
