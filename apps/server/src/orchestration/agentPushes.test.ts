import { describe, expect, it } from "vite-plus/test";

import { MessageId, ThreadId, statusAnswerMessageId } from "@cp/contracts";
import { AGENT_RESULT_CAP_BYTES, agentPeerMessageId, agentSendId } from "./agentProtocol.ts";
import {
  formatAgentResult,
  instructionsFirst,
  isDeliveryIdle,
  openMessageQuestions,
  type AgentDelivery,
  type AgentResultOutcome,
} from "./agentPushes.ts";

const header = (state: string) => `Result from agent "Compare" (threadId agent-1): ${state}`;

const format = (outcome: AgentResultOutcome, text: string | null, questions: string[] = []) =>
  formatAgentResult({
    agentTitle: "Compare",
    agentThreadId: "agent-1",
    outcome,
    text,
    questions,
  });

describe("formatAgentResult", () => {
  it("states how the request ended, then the agent's last reply", () => {
    expect(format({ kind: "finished" }, "WAL is faster.\n")).toBe(
      `${header("finished")}\n\nWAL is faster.`,
    );
    expect(format({ kind: "failed", lastError: "Model overloaded" }, "Partial")).toBe(
      `${header("failed: Model overloaded")}\n\nPartial`,
    );
    expect(format({ kind: "failed", lastError: null }, null)).toBe(
      `${header("failed")}\n\n(no final message)`,
    );
    expect(format({ kind: "stopped" }, "   ")).toBe(
      `${header("stopped before finishing")}\n\n(no final message)`,
    );
    expect(format({ kind: "failed-to-start", detail: "Provider unavailable" }, null)).toBe(
      `${header("failed to start: Provider unavailable")}\n\n(no final message)`,
    );
  });

  it("cuts a long error and a long reply at a character boundary", () => {
    const lastError = "é".repeat(400);
    const [firstLine] = format({ kind: "failed", lastError }, null).split("\n");
    expect(firstLine).toBe(header(`failed: ${"é".repeat(250)}...`));

    const reply = "€".repeat(AGENT_RESULT_CAP_BYTES);
    const body = format({ kind: "finished" }, reply).split("\n\n")[1]!;
    expect(body).toBe(
      `${"€".repeat(Math.floor(AGENT_RESULT_CAP_BYTES / 3))}\n[truncated: use cp_agent_read for the rest]`,
    );
  });

  it("lists open questions for the user after the reply", () => {
    expect(format({ kind: "finished" }, null, ["Which city?", "Which season?"])).toBe(
      `${header("finished")}\n\n(no final message)\n\nQuestions for the user:\n- Which city?\n- Which season?`,
    );
  });
});

describe("openMessageQuestions", () => {
  it("keeps unanswered message-mode questions only", () => {
    const requested = (requestId: string, question: string, responseMode?: "message") => ({
      kind: "user-input.requested",
      payload: {
        requestId,
        questions: [{ id: "q", header: "Q", question, options: [] }],
        ...(responseMode ? { responseMode } : {}),
      },
    });
    expect(
      openMessageQuestions([
        requested("native", "Approve the plan?"),
        requested("answered", "Which repo?", "message"),
        { kind: "user-input.resolved", payload: { requestId: "answered", answers: {} } },
        requested("open", "Which city?", "message"),
      ]),
    ).toEqual(["Which city?"]);
  });
});

describe("isDeliveryIdle", () => {
  const now = "2026-09-28T12:00:00.000Z";
  const ready = { status: "ready" };

  it("waits for a working session", () => {
    expect(isDeliveryIdle({ status: "running" }, null, now)).toBe(false);
    expect(isDeliveryIdle({ status: "starting" }, null, now)).toBe(false);
    expect(isDeliveryIdle(null, null, now)).toBe(true);
    expect(isDeliveryIdle({ ...ready, activeTurnId: "live" }, null, now)).toBe(false);
    expect(isDeliveryIdle(ready, null, now)).toBe(true);
  });

  it("waits for a fresh unadopted start but not a stale one", () => {
    expect(isDeliveryIdle(ready, { requestedAt: "2026-09-28T11:59:00.000Z" }, now)).toBe(false);
    expect(isDeliveryIdle(ready, { requestedAt: "2026-09-28T11:57:00.000Z" }, now)).toBe(true);
  });
});

describe("instructionsFirst", () => {
  const target = ThreadId.make("manager");
  const creator = ThreadId.make("coordinator");
  const item = (
    messageId: string,
    from: string | null,
    extra: Partial<AgentDelivery> = {},
  ): AgentDelivery => ({
    threadId: target,
    messageId: MessageId.make(messageId),
    text: "",
    source: from === null ? null : { kind: "agent", threadId: ThreadId.make(from) },
    started: false,
    deferredSequence: null,
    capacityDeferred: false,
    handled: false,
    runtimeMode: "full-access",
    interactionMode: "default",
    ...extra,
  });
  const result = (n: number, extra: Partial<AgentDelivery> = {}) =>
    item("cp-push:worker:" + n, "worker", extra);
  const peer = (n: number, from = "other") =>
    item(agentPeerMessageId(target, from, String(n)), from);
  const instruction = (n: number, from = "coordinator") =>
    item(agentSendId(target, "managed-v2:cp-managed-send:instruction-" + n), from);
  const answer = item(statusAnswerMessageId("project", "ship", "2026-01-01T00:00:00.000Z"), null);

  it("moves instructions and the user's answer ahead of routine reports, in order", () => {
    const [a, b, r1, r2, p] = [instruction(1), instruction(2), result(1), result(2), peer(1)];
    expect(instructionsFirst([r1, a, p, answer, r2, b], creator)).toEqual([
      a,
      answer,
      b,
      r1,
      p,
      r2,
    ]);
  });

  for (const [name, barrier] of Object.entries({
    "an attempted result": result(1, { started: true }),
    "a deferred result": result(1, { capacityDeferred: true }),
    "a peer message from work the creator asked for": {
      ...peer(1),
      source: {
        kind: "agent",
        threadId: ThreadId.make("other"),
        replyPath: [creator, ThreadId.make("other")],
      },
    } satisfies AgentDelivery,
    "the creator's own peer message": peer(1, "coordinator"),
    "an ordinary request": item(agentSendId(target, "plain"), "coordinator"),
    "a schedule run": item("cp-schedule:project:daily:1", null),
    "a Status reminder": item("cp-status:project:ship:1", null),
  }))
    it(`never passes ${name}`, () => {
      const [before, after, a] = [result(8), result(9), instruction(1)];
      expect(instructionsFirst([before, barrier, after, a], creator)).toEqual([
        before,
        barrier,
        a,
        after,
      ]);
    });

  it("gives no priority to a forged ID or an unknown creator", () => {
    const forged = [result(1), instruction(1, "worker")];
    expect(instructionsFirst(forged, creator)).toEqual(forged);
    const unknown = [result(1), instruction(1)];
    expect(instructionsFirst(unknown, null)).toEqual(unknown);
    const posing = [result(1), { ...answer, source: result(1).source }];
    expect(instructionsFirst(posing, creator)).toEqual(posing);
  });
});
