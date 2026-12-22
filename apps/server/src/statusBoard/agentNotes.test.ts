import type { OrchestrationEvent } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { AGENT_NOTE_MAX, makeAgentNotes, publicNote } from "./agentNotes.ts";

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
    ["It reads from /home/person/secret/file now.", "It reads from now."],
    ["The phone and/or desktop show it.", "The phone and/or desktop show it."],
    ["We can go to node next. Then we rest.", "We can go to node next. Then we rest."],
  ])("%s", (raw, expected) => {
    expect(publicNote(raw)).toBe(expected);
  });

  it.each([
    "The key is sk-ant-abcdefghijklmnopqrstuvwxyz0123456789.",
    "The password is hunter2.",
    "Use API key: abc123 for now.",
    "-----BEGIN PRIVATE KEY-----\nMIIabcdef ghijkl mnopqr\nstill going here",
    "`pnpm test`",
    "",
  ])("says nothing for %j", (raw) => {
    expect(publicNote(raw)).toBeUndefined();
  });

  it("removes tokens, addresses, IDs and file names from the middle of a sentence", () => {
    const note = publicNote(
      "I sent Zx81Qw92Er73Ty64Ui55Op46 and 1a2b3c4d5e to person@example.test about agentNotes.ts and C:\\Users\\person today.",
    )!;
    expect(note).toBe("I sent and to about and today.");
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

  it("handles hostile input quickly", () => {
    const started = performance.now();
    for (const raw of [
      "[".repeat(50_000),
      "a/".repeat(25_000),
      "-a".repeat(25_000),
      "1a".repeat(25_000),
      "<a".repeat(25_000),
      "a.".repeat(25_000),
    ])
      publicNote(raw);
    expect(performance.now() - started).toBeLessThan(2_000);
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
