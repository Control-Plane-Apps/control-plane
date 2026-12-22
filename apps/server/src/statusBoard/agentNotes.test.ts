import { ThreadId, type OrchestrationEvent } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makePeerThread } from "../agentMachines/testFixtures.ts";
import { agentCreateIds } from "../orchestration/agentProtocol.ts";
import { AGENT_NOTE_MAX, makeAgentNotes, publicNote, withAgentNotes } from "./agentNotes.ts";

const event = (type: string, payload: object, metadata: object = {}) =>
  ({
    type,
    payload,
    metadata,
    occurredAt: "2026-01-01T00:00:00.000Z",
  }) as unknown as OrchestrationEvent;
const message = (text: string, streaming: boolean, messageId = "m", role = "assistant") =>
  event("thread.message-sent", { threadId: "a", messageId, role, text, streaming });
const session = (status: string) =>
  event("thread.session-set", { threadId: "a", session: { threadId: "a", status } });

describe("publicNote", () => {
  it.each([
    ["The totals now add up.", "The totals now add up."],
    ["## Found it\n\nThe **import** dropped rows.", "Found it. The import dropped rows."],
    ["The fix is in [the importer](https://example.test/a).", "The fix is in the importer."],
    ["The fix works.\n```ts\nconst a = 1;\n```\nTests pass.", "The fix works. Tests pass."],
    ["The fix works.\n```ts\nconst unfinished = 1;", "The fix works."],
    ["Next I will check it.\n$ pnpm run test\ngit push origin main", "Next I will check it."],
    ["It reads the file. It is /home/person/secret/file now.", "It reads the file."],
    ["The phone and/or desktop show it.", "The phone and/or desktop show it."],
    ["It works. See /Users/person/My Secret Project/notes today.", "It works."],
    ["It works. The code in src/billing is ready.", "It works."],
    ["It works. It runs on db-1.internal now.", "It works."],
    ["It works. It listens on 10.1.2.3 now.", "It works."],
    ["It works. It listens on office-9:8080 now.", "It works."],
    ["It works. Then I ran git push origin main.", "It works."],
    ["It works. I changed `total` in agentNotes.ts too.", "It works."],
    [
      "Reading about 24/7 support took ~5 minutes, e.g. in the app today.",
      "Reading about 24/7 support took ~5 minutes, e.g. in the app today.",
    ],
    ["The fix works.\nterraform apply prod now", "The fix works."],
    ["The fix works.\nconst total = items.reduce(sum)", "The fix works."],
    ["The fix works. DROP TABLE users now please.", "The fix works."],
    ["The import dropped 3 rows at 12:30.", "The import dropped 3 rows at 12:30."],
    ["We can go to node next. Then we rest.", "We can go to node next. Then we rest."],
  ])("%s", (raw, expected) => {
    expect(publicNote(raw)).toBe(expected);
  });

  it.each([
    "The key is sk-ant-abcdefghijklmnopqrstuvwxyz0123456789.",
    "The password is hunter2.",
    "Use API key: abc123 for now.",
    "I set the password to hunter2 for now.",
    "The passwd is hunter2 on staging.",
    "Das Passwort ist hunter2 im Test.",
    "-----BEGIN PRIVATE KEY-----\nMIIabcdef ghijkl mnopqr\nstill going here",
    "`pnpm test`",
    "",
  ])("says nothing for %j", (raw) => {
    expect(publicNote(raw)).toBeUndefined();
  });

  it.each([
    "I sent Zx81Qw92Er73Ty64Ui55Op46 to them.",
    "The commit 1a2b3c4d5e is in.",
    "I wrote to person@example.test about it.",
    "It is under C:\\Users\\person today.",
    "The server took qWeRtYuIoPaSdFgHjKlZxCvBnMqWeRtYuIoPaSdF at once.",
  ])("leaves out the whole sentence: %s", (sentence) => {
    expect(publicNote(`The totals add up. ${sentence} Tests pass.`)).toBe(
      "The totals add up. Tests pass.",
    );
  });

  it("stays within the limit, ends on a sentence and is stable when cleaned twice", () => {
    const note = publicNote("The totals now add up for every order. ".repeat(20))!;
    expect(note.length).toBeLessThanOrEqual(AGENT_NOTE_MAX);
    expect(note.endsWith(".")).toBe(true);
    expect(publicNote(note)).toBe(note);
    const single = publicNote("word ".repeat(200))!;
    expect(single.length).toBeLessThanOrEqual(AGENT_NOTE_MAX);
    expect(single.endsWith("…")).toBe(true);
  });

  // A pattern that backtracks badly runs into the test timeout.
  it("handles hostile input", () => {
    for (const raw of [
      "[".repeat(50_000),
      "a/".repeat(25_000),
      "-a".repeat(25_000),
      "1a".repeat(25_000),
      "<a".repeat(25_000),
      "a.".repeat(25_000),
      "/a b".repeat(12_000),
      "aB".repeat(25_000),
      "SELECT ".repeat(7_000),
    ])
      publicNote(raw);
  });
});

describe("agent notes", () => {
  it("joins streamed text and publishes it only when the message completes", () => {
    const notes = makeAgentNotes();
    notes.record(session("running"));
    notes.record(message("The totals ", true));
    notes.record(message("private thinking here", true, "r", "reasoning"));
    notes.record(message("now add up.", true));
    expect(notes.get("a")).toBeUndefined();
    notes.record(message("", false));
    expect(notes.get("a")).toEqual({
      text: "The totals now add up.",
      at: "2026-01-01T00:00:00.000Z",
    });
    // Work after it with nothing readable keeps the last real note.
    notes.record(message("`ls`", true, "m2"));
    notes.record(message("", false, "m2"));
    expect(notes.get("a")?.text).toBe("The totals now add up.");
  });

  it.each([
    session("ready"),
    session("stopped"),
    event("thread.deleted", { threadId: "a" }),
    event("thread.turn-start-requested", { threadId: "a" }),
  ])("clears when the turn ends or the next begins", (end) => {
    const notes = makeAgentNotes();
    notes.record(message("The totals now add up.", true));
    notes.record(message("", false));
    notes.record(end);
    expect(notes.get("a")).toBeUndefined();
  });

  it("shares notes of agents and of those a linked home placed, never a user's thread", () => {
    const notes = makeAgentNotes();
    const sent = (threadId: string, messageId: string, role: string) =>
      notes.record(
        event("thread.message-sent", {
          threadId,
          messageId,
          role,
          text: "The totals now add up.",
          streaming: false,
        }),
      );
    // What a home sends: the ID of its first message, or of a later one.
    sent("placed", agentCreateIds("coordinator", "request-1").messageId, "user");
    sent("resumed", "cp-remote-send:resumed:instruction-1", "user");
    sent("mine", "message-1", "user");
    for (const id of ["placed", "resumed", "mine", "worker"]) sent(id, "a-" + id, "assistant");
    const busy = { hasPendingUserInput: true };
    const threads = withAgentNotes(
      [
        makePeerThread("placed", busy),
        makePeerThread("resumed", busy),
        makePeerThread("mine", busy),
        makePeerThread("worker", { ...busy, createdByThreadId: ThreadId.make("manager") }),
        makePeerThread("idle", { createdByThreadId: ThreadId.make("manager") }),
      ],
      notes,
    );
    expect(threads.filter((t) => t.agentNote).map((t) => t.id)).toEqual([
      "placed",
      "resumed",
      "worker",
    ]);
  });

  it("ignores imported history and stays bounded", () => {
    const notes = makeAgentNotes();
    notes.record(
      event(
        "thread.message-sent",
        {
          threadId: "a",
          messageId: "m",
          role: "assistant",
          text: "Old words here.",
          streaming: false,
        },
        { historyImport: true },
      ),
    );
    expect(notes.get("a")).toBeUndefined();
    for (let i = 0; i < 600; i++)
      notes.record(
        event("thread.message-sent", {
          threadId: "t" + i,
          messageId: "m" + i,
          role: "assistant",
          text: "New words here.",
          streaming: false,
        }),
      );
    expect(notes.get("t0")).toBeUndefined();
    expect(notes.get("t599")).toBeDefined();
  });
});
