import {
  ThreadId,
  TurnId,
  type OrchestrationLatestTurn,
  type OrchestrationSession,
} from "@cp/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  LEGACY_PEER_CREATED_AT_WINDOW_MS,
  REMOTE_START_GRACE_MS,
  judgeRequest,
  REPEATED_REQUEST_GRACE_MS,
  matchesLifecyclePeerCreatedAt,
  remotePhase,
  remoteReadTurns,
  remoteResultText,
  remoteStartFailureDetail,
  type PeerThreadView,
} from "./remoteAgentState.ts";

const T0 = "2026-01-01T12:00:00.000Z";

const session = (
  status: OrchestrationSession["status"],
  lastError: string | null = null,
): OrchestrationSession => ({
  threadId: ThreadId.make("agent-1"),
  status,
  providerName: "codex",
  runtimeMode: "full-access",
  activeTurnId: null,
  lastError,
  updatedAt: T0,
});

const turn = (
  turnId: string,
  state: OrchestrationLatestTurn["state"],
  requestedAt = T0,
): OrchestrationLatestTurn => ({
  turnId: TurnId.make(turnId),
  state,
  requestedAt,
  startedAt: requestedAt,
  completedAt: state === "running" ? null : requestedAt,
  assistantMessageId: null,
});

const view = (overrides: Partial<PeerThreadView> = {}): PeerThreadView => ({
  latestTurn: null,
  session: session("ready"),
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  latestUserMessageAt: null,
  ...overrides,
});

const judge = (thread: PeerThreadView, baselineTurnId: string | null = "turn-0", sentAgeMs = 0) =>
  judgeRequest({ baselineTurnId, thread, sentAgeMs });

describe("judgeRequest", () => {
  it("waits while the agent is busy or blocked on the user, even after a new turn ended", () => {
    const ended = turn("turn-1", "completed");
    for (const thread of [
      view({ latestTurn: ended, hasPendingApprovals: true }),
      view({ latestTurn: ended, hasPendingUserInput: true }),
      view({ latestTurn: ended, session: session("starting") }),
      view({ latestTurn: ended, session: session("running") }),
    ]) {
      expect(judge(thread, "turn-0", 60_000)).toEqual({ kind: "waiting" });
    }
  });

  it("is done when a turn newer than the baseline finished, failed or was interrupted", () => {
    expect(judge(view({ latestTurn: turn("turn-1", "completed") }))).toEqual({
      kind: "done",
      outcome: { kind: "finished" },
      startFailure: false,
    });
    expect(
      judge(view({ latestTurn: turn("turn-1", "error"), session: session("ready", "Overloaded") })),
    ).toEqual({
      kind: "done",
      outcome: { kind: "failed", lastError: "Overloaded" },
      startFailure: false,
    });
    expect(judge(view({ latestTurn: turn("turn-1", "error"), session: null }))).toEqual({
      kind: "done",
      outcome: { kind: "failed", lastError: null },
      startFailure: false,
    });
    expect(judge(view({ latestTurn: turn("turn-1", "interrupted") }))).toEqual({
      kind: "done",
      outcome: { kind: "stopped" },
      startFailure: false,
    });
  });

  it("treats any turn as new when there was no baseline", () => {
    expect(judge(view({ latestTurn: turn("turn-1", "completed") }), null)).toMatchObject({
      kind: "done",
      outcome: { kind: "finished" },
    });
  });

  it("is not done when the latest turn is still the baseline", () => {
    for (const state of ["completed", "error", "interrupted"] as const) {
      expect(judge(view({ latestTurn: turn("turn-0", state) }), "turn-0", 10 * 60_000)).toEqual({
        kind: "waiting",
      });
    }
  });

  it("waits while the new turn is running", () => {
    expect(judge(view({ latestTurn: turn("turn-1", "running") }))).toEqual({ kind: "waiting" });
  });

  it("ends a repeated request once a turn took the message, or when a reset hides that turn", () => {
    const later = "2026-01-01T12:00:05.000Z";
    const old = turn("turn-0", "completed");
    const repeated = (latestTurn: PeerThreadView["latestTurn"], sentAgeMs = 0) =>
      judgeRequest({
        baselineTurnId: "turn-0",
        thread: view({ latestTurn, latestUserMessageAt: later }),
        sentAgeMs,
        repeated: true,
      }).kind;
    expect(repeated(old)).toBe("waiting");
    expect(repeated(turn("turn-0", "completed", later))).toBe("done");
    // The message joined a turn that was already running.
    expect(repeated({ ...old, completedAt: "2026-01-01T12:00:06.000Z" })).toBe("done");
    expect(repeated(null, REPEATED_REQUEST_GRACE_MS)).toBe("waiting");
    expect(repeated(null, REPEATED_REQUEST_GRACE_MS + 1)).toBe("done");
    // A turn that goes on after a restart, with the message behind it.
    expect(repeated(turn("turn-0", "running"), REPEATED_REQUEST_GRACE_MS + 1)).toBe("waiting");
  });

  it("reads a session error with no new turn as a start failure at once", () => {
    expect(
      judge(
        view({ latestTurn: turn("turn-0", "completed"), session: session("error", "No model") }),
      ),
    ).toEqual({
      kind: "done",
      outcome: { kind: "failed-to-start", detail: "No model" },
      startFailure: true,
    });
  });

  it("reads a stopped or interrupted session with no new turn as a start failure only after the grace", () => {
    for (const status of ["stopped", "interrupted"] as const) {
      const thread = view({ latestTurn: turn("turn-0", "completed"), session: session(status) });
      expect(judge(thread, "turn-0", 1_000)).toEqual({ kind: "waiting" });
      expect(judge(thread, "turn-0", REMOTE_START_GRACE_MS)).toEqual({ kind: "waiting" });
      expect(judge(thread, "turn-0", REMOTE_START_GRACE_MS + 1)).toEqual({
        kind: "done",
        outcome: { kind: "failed-to-start", detail: null },
        startFailure: true,
      });
    }
  });

  it("waits with no session and no turn yet", () => {
    expect(judge(view({ session: null }), null, 10 * 60_000)).toEqual({ kind: "waiting" });
    expect(judge(view({ session: session("idle") }), null, 10 * 60_000)).toEqual({
      kind: "waiting",
    });
  });
});

describe("remotePhase", () => {
  const phase = (thread: PeerThreadView | null, reachable = true, requestPending = false) =>
    remotePhase({ thread, reachable, requestPending });

  it("is stale when the machine is unreachable or the thread is unknown", () => {
    expect(phase(view({ session: session("running") }), false)).toBe("stale");
    expect(phase(null)).toBe("stale");
  });

  it("maps pending approvals, input and live sessions first", () => {
    expect(phase(view({ hasPendingApprovals: true, hasPendingUserInput: true }))).toBe(
      "waiting_for_approval",
    );
    expect(phase(view({ hasPendingUserInput: true }))).toBe("waiting_for_input");
    expect(phase(view({ session: session("starting") }))).toBe("starting");
    expect(phase(view({ session: session("running"), latestTurn: turn("t", "error") }))).toBe(
      "running",
    );
  });

  it("keeps detached work live and gives session failures precedence", () => {
    for (const backgroundLiveness of ["working", "monitoring"] as const) {
      expect(phase(view({ backgroundLiveness, latestTurn: turn("t", "completed") }))).toBe(
        "running",
      );
      expect(phase(view({ backgroundLiveness, session: session("error") }))).toBe("failed");
    }
  });

  it("reads a request the peer has not started as starting", () => {
    expect(phase(view({ latestTurn: turn("t", "completed") }), true, true)).toBe("starting");
  });

  it("maps the latest turn when idle", () => {
    expect(phase(view({ latestTurn: turn("t", "error") }))).toBe("failed");
    expect(phase(view({ latestTurn: turn("t", "completed") }))).toBe("completed");
    expect(phase(view({ latestTurn: turn("t", "interrupted") }))).toBe("idle");
    expect(phase(view({ session: null }))).toBe("idle");
  });
});

const user = (text: string) => ({ role: "user", text, streaming: false });
const assistant = (text: string, streaming = false) => ({ role: "assistant", text, streaming });

describe("remoteReadTurns", () => {
  const messages = [
    assistant("greeting before any request"),
    user("A"),
    assistant("draft a"),
    assistant("a1"),
    user("B"),
    assistant("   "),
    user("C"),
    assistant("c so far", true),
  ];

  it("groups replies under requests; earlier turns read completed or interrupted", () => {
    expect(remoteReadTurns({ messages, latestTurnState: "running", limit: 10 })).toEqual([
      { state: "completed", request: "A", result: "a1" },
      { state: "interrupted", request: "B", result: null },
      { state: "running", request: "C", result: null },
    ]);
  });

  it("maps the latest turn's state", () => {
    const last = (latestTurnState: Parameters<typeof remoteReadTurns>[0]["latestTurnState"]) =>
      remoteReadTurns({ messages, latestTurnState, limit: 10 }).at(-1)?.state;
    expect(last(null)).toBe("queued");
    expect(last("error")).toBe("failed");
    expect(last("completed")).toBe("completed");
    expect(last("interrupted")).toBe("interrupted");
  });

  it("does not count a streaming reply as a result", () => {
    expect(
      remoteReadTurns({
        messages: [user("A"), assistant("done"), assistant("more", true)],
        latestTurnState: "running",
        limit: 5,
      }),
    ).toEqual([{ state: "running", request: "A", result: "done" }]);
  });

  it("keeps the latest `limit` requests, oldest first", () => {
    expect(
      remoteReadTurns({ messages, latestTurnState: "completed", limit: 2 }).map(
        (entry) => entry.request,
      ),
    ).toEqual(["B", "C"]);
  });

  it("is empty with no requests", () => {
    expect(
      remoteReadTurns({ messages: [assistant("hi")], latestTurnState: null, limit: 5 }),
    ).toEqual([]);
  });
});

describe("remoteResultText", () => {
  const messages = [
    { id: "u1", ...user("first") },
    { id: "a1", ...assistant("old reply") },
    { id: "req", ...user("the request") },
    { id: "a2", ...assistant("partial") },
    { id: "a3", ...assistant("final") },
    { id: "a4", ...assistant("   ") },
    { id: "a5", ...assistant("still writing", true) },
  ];

  it("is the last complete reply after the request", () => {
    expect(remoteResultText({ messages, requestMessageId: "req" })).toBe("final");
  });

  it("is null when nothing after the request is a complete reply", () => {
    expect(
      remoteResultText({ messages: messages.slice(0, 3), requestMessageId: "req" }),
    ).toBeNull();
  });

  it("distinguishes a missing request from a confirmed empty reply", () => {
    for (const page of [messages.slice(3), messages.slice(0, 2), []]) {
      expect(remoteResultText({ messages: page, requestMessageId: "req" })).toBeUndefined();
    }
  });

  it("keeps a manager's mid-turn answer inside the original request", () => {
    for (const prefix of ["reply:", "peer:reply:"]) {
      const turnId = TurnId.make("original");
      const answer = {
        id: "cp-remote-send:worker:" + prefix + "digest",
        ...user("Continue."),
        source: {
          kind: "agent" as const,
          threadId: ThreadId.make("manager"),
          answerTurnId: turnId,
        },
      };
      expect(
        remoteResultText({
          messages: [...messages.slice(0, 3), answer, ...messages.slice(3)],
          requestMessageId: "req",
          requestTurnId: turnId,
          answers: [{ turnId, messageId: answer.id, sender: "manager", question: "question" }],
        }),
      ).toBe("final");
    }
  });

  it("does not infer ownership across distinct assistant turns without a user boundary", () => {
    expect(
      remoteResultText({
        messages: [
          { id: "req", ...user("the request") },
          { id: "draft", turnId: "original", ...assistant("first reply") },
          { id: "a2", turnId: "another", ...assistant("unrelated reply") },
        ],
        requestMessageId: "req",
        latestTurn: turn("another", "completed"),
      }),
    ).toBeUndefined();
  });

  it("reads a completed turn's reply when the peer names a guessed reply id", () => {
    // Office-1, December 19: a checkpoint renamed the turn's reply to
    // `assistant:<turnId>`, which never became a message.
    const latestTurn = { ...turn("t1", "completed"), assistantMessageId: "assistant:t1" as never };
    const page = [
      { id: "req", ...user("the request") },
      { id: "r1", turnId: "t1", ...assistant("thinking aloud") },
      { id: "r2", turnId: "t1", ...assistant("the answer") },
    ];
    expect(
      remoteResultText({
        messages: page,
        requestMessageId: "req",
        latestTurn,
        requestTurnId: "t1",
      }),
    ).toBe("the answer");
    expect(
      remoteResultText({
        messages: [...page.slice(0, 2), { id: "r2", turnId: "t1", ...assistant("half", true) }],
        requestMessageId: "req",
        latestTurn,
        requestTurnId: "t1",
      }),
    ).toBeUndefined();
    expect(
      remoteResultText({
        messages: [page[0]!, { id: "x", turnId: "t0", ...assistant("another turn") }],
        requestMessageId: "req",
        latestTurn,
        requestTurnId: "t1",
      }),
    ).toBeUndefined();
  });

  it("never borrows a later turn's reply for an empty request", () => {
    expect(
      remoteResultText({
        messages: messages.slice(0, 1).concat(messages.slice(2)),
        requestMessageId: "u1",
      }),
    ).toBeNull();
  });
});

describe("remoteStartFailureDetail", () => {
  const failed = (payload: unknown) => ({ kind: "provider.turn.start.failed", payload });

  it("returns the detail of the start failure for this request", () => {
    expect(
      remoteStartFailureDetail({
        activities: [
          failed({ requestId: "other", detail: "Wrong request" }),
          { kind: "provider.turn.started", payload: { requestId: "req", detail: "Not a failure" } },
          failed({ requestId: "req", detail: "Model gpt-9 is not available" }),
        ],
        requestMessageId: "req",
      }),
    ).toBe("Model gpt-9 is not available");
  });

  it("prefers the latest matching failure", () => {
    expect(
      remoteStartFailureDetail({
        activities: [
          failed({ requestId: "req", detail: "first" }),
          failed({ requestId: "req", detail: "second" }),
        ],
        requestMessageId: "req",
      }),
    ).toBe("second");
  });

  it("is null without a matching failure or a usable detail", () => {
    const detail = (activities: ReadonlyArray<{ kind: string; payload: unknown }>) =>
      remoteStartFailureDetail({ activities, requestMessageId: "req" });
    expect(detail([])).toBeNull();
    expect(detail([failed(null), failed("req"), failed({ requestId: "other" })])).toBeNull();
    expect(detail([failed({ requestId: "req", detail: "" })])).toBeNull();
    expect(detail([failed({ requestId: "req", detail: 42 })])).toBeNull();
  });
});

describe("matchesLifecyclePeerCreatedAt", () => {
  const home = "2026-12-15T04:08:23.148Z";
  const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Date.parse(home) + ms));

  it("accepts a legacy peer thread stamped at or shortly after the home reservation", () => {
    const legacy = { createdAt: home };
    expect(matchesLifecyclePeerCreatedAt(legacy, home)).toBe(true);
    expect(matchesLifecyclePeerCreatedAt(legacy, "2026-12-15T04:08:23.648Z")).toBe(true);
    expect(matchesLifecyclePeerCreatedAt(legacy, at(2_700))).toBe(true);
    expect(matchesLifecyclePeerCreatedAt(legacy, at(LEGACY_PEER_CREATED_AT_WINDOW_MS))).toBe(true);
  });

  it("refuses a legacy peer thread stamped before home or far after it", () => {
    const legacy = { createdAt: home };
    expect(matchesLifecyclePeerCreatedAt(legacy, at(-1))).toBe(false);
    expect(matchesLifecyclePeerCreatedAt(legacy, at(LEGACY_PEER_CREATED_AT_WINDOW_MS + 1))).toBe(
      false,
    );
    expect(matchesLifecyclePeerCreatedAt(legacy, "not-a-date")).toBe(false);
    expect(matchesLifecyclePeerCreatedAt({ createdAt: "not-a-date" }, at(10))).toBe(false);
  });

  it("requires an exact match once peerCreatedAt is stored", () => {
    const verified = { createdAt: home, peerCreatedAt: at(500) };
    expect(matchesLifecyclePeerCreatedAt(verified, at(500))).toBe(true);
    expect(matchesLifecyclePeerCreatedAt(verified, at(501))).toBe(false);
    expect(matchesLifecyclePeerCreatedAt(verified, home)).toBe(false);
  });
});
