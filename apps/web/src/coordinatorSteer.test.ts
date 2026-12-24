import { TurnId } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  forgetSteer,
  sendsIntoCoordinatorTurn,
  steerOutcome,
  takeUnreadSteers,
  trackSteer,
  type SteeredThread,
} from "./coordinatorSteer";
import type { QueuedComposerMessage } from "./queuedMessageStore";

const turnId = TurnId.make("turn-1");
const at = (second: number) => `2026-12-24T12:00:${String(second).padStart(2, "0")}.000Z`;
const activity = (kind: string, second: number, payload: Record<string, unknown> = {}) => ({
  kind,
  turnId,
  createdAt: at(second),
  payload,
});
const accepted = activity("provider.user-steer.accepted", 5, { requestId: "m1" });
const reply = (second: number) => ({
  id: "reply",
  role: "assistant",
  text: "Yes.",
  turnId,
  createdAt: at(second),
});
const thread = (over: Partial<SteeredThread> = {}): SteeredThread => ({
  latestTurn: { turnId, state: "running", requestedAt: at(0) },
  activities: [accepted],
  messages: [],
  ...over,
});
const stopped = { turnId, state: "interrupted" as const, requestedAt: at(0) };
const message = (id: string): QueuedComposerMessage => ({
  id,
  prompt: `prompt ${id}`,
  images: [],
  files: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
  submissionIntent: "foreground",
  createdAt: at(4),
});

describe("sending into a coordinator turn", () => {
  const base = {
    coordinator: true,
    running: true,
    providerName: "claudeAgent",
    queuedCount: 0,
    blockedByRequest: false,
    plainText: true,
    answersStatus: false,
    settingsChanged: false,
  };

  it("sends plain text into a running Claude coordinator", () => {
    expect(sendsIntoCoordinatorTurn(base)).toBe(true);
  });

  it.each([
    { coordinator: false },
    { running: false },
    { providerName: "codex" },
    { queuedCount: 1 },
    { blockedByRequest: true },
    { plainText: false },
    { answersStatus: true },
    { settingsChanged: true },
  ])("holds the message when %o", (over) => {
    expect(sendsIntoCoordinatorTurn({ ...base, ...over })).toBe(false);
  });
});

describe("whether Claude read a message sent into its turn", () => {
  it("is unread when the turn stops before the running tool ends", () => {
    expect(steerOutcome(thread(), "m1")).toBeNull();
    expect(steerOutcome(thread({ latestTurn: stopped }), "m1")).toBe("unread");
    expect(steerOutcome(thread({ latestTurn: { ...stopped, state: "error" } }), "m1")).toBe(
      "unread",
    );
  });

  it("is read once the turn writes after a tool that ended with it waiting", () => {
    const activities = [accepted, activity("tool.completed", 8)];
    expect(steerOutcome(thread({ activities, latestTurn: stopped }), "m1")).toBe("unread");
    expect(
      steerOutcome(thread({ activities, latestTurn: stopped, messages: [reply(9)] }), "m1"),
    ).toBe("read");
  });

  it("does not take unrelated progress for a read", () => {
    const messages = [reply(9)];
    for (const activities of [
      [accepted],
      [accepted, activity("tool.completed", 3)],
      [accepted, activity("tool.completed", 5)],
      [accepted, activity("tool.completed", 8, { parentToolUseId: "p" })],
      [accepted, activity("tool.completed", 9)],
    ])
      expect(steerOutcome(thread({ activities, messages, latestTurn: stopped }), "m1")).toBe(
        "unread",
      );
  });

  it("is unread when a newer turn hides how this one ended", () => {
    const newer = { turnId: TurnId.make("turn-2"), state: "running" as const, requestedAt: at(9) };
    expect(steerOutcome(thread({ latestTurn: newer }), "m1")).toBe("unread");
  });

  it("leaves a finished turn to answer it next", () => {
    expect(steerOutcome(thread({ latestTurn: { ...stopped, state: "completed" } }), "m1")).toBe(
      "read",
    );
  });
});

describe("a message that misses the turn", () => {
  it("is not offered back once it started its own turn", () => {
    const sent = { id: "m1", role: "user", text: "prompt m1", createdAt: at(5) };
    const own = { turnId: TurnId.make("turn-2"), state: "running" as const, requestedAt: at(6) };
    expect(steerOutcome(thread({ activities: [], messages: [sent] }), "m1")).toBeNull();
    expect(steerOutcome(thread({ activities: [], messages: [sent], latestTurn: own }), "m1")).toBe(
      "read",
    );
  });
});

describe("putting unread messages back", () => {
  it("returns each one once, also before the server accepted it", () => {
    trackSteer("a", message("m1"));
    trackSteer("a", message("m2"));
    trackSteer("b", message("m3"));
    expect(takeUnreadSteers("a", thread())).toEqual([]);
    expect(takeUnreadSteers("a", thread(), true).map(({ id }) => id)).toEqual(["m1", "m2"]);
    expect(takeUnreadSteers("a", thread(), true)).toEqual([]);
    forgetSteer("b", "m3");
    expect(takeUnreadSteers("b", thread(), true)).toEqual([]);
  });

  it("notices a Stop from another device and keeps quiet about a read one", () => {
    trackSteer("a", message("m1"));
    expect(takeUnreadSteers("a", thread({ latestTurn: stopped })).map(({ id }) => id)).toEqual([
      "m1",
    ]);
    trackSteer("a", message("m1"));
    const read = thread({
      activities: [accepted, activity("tool.completed", 8)],
      messages: [reply(9)],
    });
    expect(takeUnreadSteers("a", read, true)).toEqual([]);
  });
});
