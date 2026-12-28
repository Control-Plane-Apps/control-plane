import { MessageId, TurnId } from "@cp/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  SLOW_SEND_MS,
  START_WAIT_MS,
  turnProgress,
  type PendingSend,
  type TurnProgressThread,
} from "./turnProgress.ts";

const base = Date.parse("2026-12-25T12:00:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(base + seconds * 1_000));
const now = (seconds: number) => base + seconds * 1_000;
const turnId = TurnId.make("turn");

const user = (id: string, seconds: number): TurnProgressThread["messages"][number] => ({
  id: MessageId.make(id),
  role: "user",
  createdAt: at(seconds),
});
const reply = (seconds: number): TurnProgressThread["messages"][number] => ({
  id: MessageId.make("reply"),
  role: "assistant",
  createdAt: at(seconds),
});
const running = (startedAt: number): TurnProgressThread["latestTurn"] => ({
  turnId,
  state: "running",
  requestedAt: at(startedAt),
  startedAt: at(startedAt),
  completedAt: null,
});
const activity = (kind: string, seconds: number, payload: Record<string, unknown> = {}) =>
  ({ kind, turnId, createdAt: at(seconds), payload }) as TurnProgressThread["activities"][number];

/** An idle thread whose last turn ended before the send at 0. */
const idle: TurnProgressThread = {
  messages: [user("earlier", -60), reply(-50)],
  activities: [],
  session: { status: "ready", updatedAt: at(-50) },
  latestTurn: { ...running(-59)!, state: "completed", completedAt: at(-50) },
};
const delivered = { ...idle, messages: [...idle.messages, user("sent", 0)] };
const send: PendingSend = {
  messageId: MessageId.make("sent"),
  sentAt: at(0),
  acceptedAt: null,
  behindTurnId: null,
};

const read = (over: Partial<Parameters<typeof turnProgress>[0]> = {}) => {
  const progress = turnProgress({
    connection: "connected",
    send: null,
    thread: idle,
    now: now(0),
    ...over,
  });
  return progress && { phase: progress.phase, label: progress.activity?.label ?? "Thinking" };
};

describe("turnProgress", () => {
  it("shows nothing on an idle thread", () => {
    expect(read()).toBeNull();
    expect(read({ thread: null })).toBeNull();
  });

  it("follows a send through a server that takes five seconds to answer and four to start", () => {
    const steps = [
      [0, idle, send],
      [SLOW_SEND_MS / 1_000 - 0.1, idle, send],
      [SLOW_SEND_MS / 1_000, idle, send],
      // The command is acknowledged before its message arrives.
      [5, idle, { ...send, acceptedAt: at(5) }],
      [5.1, delivered, null],
      [5.2, { ...delivered, session: { status: "starting", updatedAt: at(0) } }, null],
      [9.4, { ...delivered, latestTurn: running(9.4) }, null],
    ] as const;
    expect(
      steps.map(
        ([seconds, thread, pending]) => read({ now: now(seconds), thread, send: pending })?.label,
      ),
    ).toEqual([
      "Sending",
      "Sending",
      "Still sending",
      "Thinking",
      "Thinking",
      "Thinking",
      "Thinking",
    ]);
  });

  it("asks to be read again when a send turns slow", () => {
    const input = { connection: "connected", send, thread: idle, now: now(1) } as const;
    expect(turnProgress(input)?.recheckAt).toBe(now(0) + SLOW_SEND_MS);
    expect(turnProgress({ ...input, now: now(4) })?.recheckAt).toBeNull();
  });

  it("never says Thinking for a message the server does not have", () => {
    for (const connection of ["connected", "connecting", "reconnecting", "offline"] as const)
      for (const seconds of [0, 5, 120])
        expect(read({ connection, send, now: now(seconds) })?.label).not.toBe("Thinking");
  });

  it("says a dropped connection instead of guessing at the turn", () => {
    const live = { ...delivered, latestTurn: running(1) };
    expect(read({ connection: "reconnecting", send })?.label).toBe("Reconnecting");
    expect(read({ connection: "reconnecting", thread: live })?.label).toBe("Reconnecting");
    expect(read({ connection: "offline", send })?.label).toBe("Waiting for connection");
    expect(read({ connection: "offline", thread: live })).toBeNull();
    expect(read({ connection: "reconnecting" })).toBeNull();
  });

  it("clears when a send fails or its turn could not start", () => {
    expect(read({ send: null })).toBeNull();
    const failed = {
      ...delivered,
      activities: [activity("provider.turn.start.failed", 1, { requestId: "sent" })],
    };
    expect(read({ thread: failed, now: now(1) })).toBeNull();
    const errored = { ...delivered, session: { status: "error", updatedAt: at(1) } } as const;
    expect(read({ thread: errored, now: now(1) })).toBeNull();
  });

  it("queues behind a busy turn until its next step", () => {
    const busy: TurnProgressThread = {
      ...delivered,
      session: { status: "running", updatedAt: at(-20) },
      latestTurn: running(-20),
      activities: [activity("tool.started", -5), activity("tool.updated", 2)],
    };
    const label = (over: Partial<TurnProgressThread>) =>
      read({ thread: { ...busy, ...over }, now: now(3) })?.label;
    expect(label({})).toBe("Queued, finishing the current step");
    expect(label({ activities: [activity("tool.started", 2, { agentId: "a" })] })).toBe(
      "Queued, finishing the current step",
    );
    expect(label({ activities: [activity("tool.completed", 2)] })).toBe("Thinking");
    expect(label({ messages: [...busy.messages, reply(2)] })).toBe("Thinking");
    // Unconfirmed, it is not queued anywhere yet.
    expect(read({ thread: { ...busy, messages: idle.messages }, send })?.label).toBe("Sending");
    // Accepted, its message is a moment behind. The old step does not flash back.
    expect(
      read({
        thread: { ...busy, messages: idle.messages },
        send: { ...send, acceptedAt: at(1), behindTurnId: turnId },
        now: now(1),
      })?.label,
    ).toBe("Queued, finishing the current step");
  });

  it("does not queue a message behind the turn it began", () => {
    // The thread list can show the new turn before the conversation has the message.
    const early = { ...idle, latestTurn: running(1) };
    const accepted = { ...send, acceptedAt: at(1) };
    expect(read({ thread: early, send: accepted, now: now(1) })?.label).toBe("Thinking");
    const behindAnother = { ...accepted, behindTurnId: TurnId.make("earlier") };
    expect(read({ thread: early, send: behindAnother, now: now(1) })?.label).toBe("Thinking");
  });

  it("keeps the user's own line when an agent's report lands after their message", () => {
    const report = {
      ...user("report", 0.5),
      source: { kind: "agent" },
    } as TurnProgressThread["messages"][number];
    const reported = { ...delivered, messages: [...delivered.messages, report] };
    expect(read({ thread: reported, now: now(1) })?.label).toBe("Thinking");
    const busy = { ...reported, latestTurn: running(-20) };
    expect(read({ thread: busy, now: now(1) })?.phase).toBe("queued");
    const answered = { ...busy, messages: [...delivered.messages, reply(0.4), report] };
    expect(read({ thread: answered, now: now(1) })?.phase).toBe("thinking");
  });

  it("times this client's own message by its own clock, however far ahead it runs", () => {
    const ahead = 120;
    const own = { ...send, sentAt: at(ahead), acceptedAt: at(ahead + 1) };
    const at2 = (seconds: number) => read({ thread: delivered, send: own, now: now(seconds) });
    expect(at2(ahead + 2)?.label).toBe("Thinking");
    expect(at2(ahead + 61)).toBeNull();
  });

  it("gives a message that waited offline its full minute once the server has it", () => {
    const thread = { ...idle, messages: [...idle.messages, user("sent", 600)] };
    const at2 = (seconds: number) => read({ thread, send, now: now(seconds) });
    expect(at2(601)?.label).toBe("Thinking");
    expect(at2(659)?.label).toBe("Thinking");
    expect(at2(661)).toBeNull();
  });

  it("does not queue behind an agent's report or the message that began the turn", () => {
    const report = {
      ...user("report", 0),
      source: { kind: "agent" },
    } as TurnProgressThread["messages"][number];
    expect(read({ thread: { ...idle, messages: [report], latestTurn: running(-20) } })?.label).toBe(
      "Thinking",
    );
    expect(read({ thread: { ...delivered, latestTurn: running(1) } })?.label).toBe("Thinking");
  });

  it("reads the same after a reload, from the server's copy alone", () => {
    expect(read({ thread: delivered, now: now(1) })?.label).toBe("Thinking");
    const starting = { ...delivered, session: { status: "starting", updatedAt: at(0) } } as const;
    expect(read({ thread: starting, now: now(4) })?.label).toBe("Thinking");
    // A thread whose session was stopped starts a new one.
    const stopped = { ...delivered, session: { status: "stopped", updatedAt: at(-9) } } as const;
    expect(read({ thread: stopped, now: now(1) })?.label).toBe("Thinking");
  });

  it("does not revive a message nobody answered", () => {
    expect(read({ thread: delivered, now: now(0) + START_WAIT_MS })).toBeNull();
    expect(read({ send: { ...send, acceptedAt: at(0) }, now: now(0) + START_WAIT_MS })).toBeNull();
    const stoppedAfter = {
      ...delivered,
      session: { status: "stopped", updatedAt: at(1) },
    } as const;
    expect(read({ thread: stoppedAfter, now: now(2) })).toBeNull();
  });
});
