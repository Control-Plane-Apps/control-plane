import { describe, expect, it } from "vite-plus/test";

import type { RemoteAgentQueuedSend } from "@cp/contracts";
import { isSentText, resumeAssignment } from "../orchestration/agentProtocol.ts";
import { enqueueSend, textWithWaitingResults } from "./queuedDecision.ts";
import { TEST_NOW, makeRecord } from "./testFixtures.ts";

const prefix = "cp-remote-send:remote-1:";
const owner = { id: "coordinator", title: "Acme" };
const send = (
  id: string,
  sender: { id: string; title: string },
  extra: Partial<RemoteAgentQueuedSend> = {},
): RemoteAgentQueuedSend => ({
  messageId: prefix + id,
  text: id,
  replyTo: owner.id,
  queuedAt: TEST_NOW,
  sender,
  ...extra,
});
const worker = { id: "worker", title: "Worker" };
const result = (n: number, extra: Partial<RemoteAgentQueuedSend> = {}) =>
  send("result:" + n, worker, extra);
const peer = (n: number, extra: Partial<RemoteAgentQueuedSend> = {}) =>
  send("peer:" + n, { id: "other", title: "Other" }, extra);
const instruction = (id: string, extra: Partial<RemoteAgentQueuedSend> = {}) =>
  send("instruction-" + id, owner, extra);
const decision = {
  machine: "mini",
  project: "peer-project",
  created: TEST_NOW,
  peerCreated: TEST_NOW,
  answer: "answer",
  opened: TEST_NOW,
  status: "ship",
  assignment: "assignment",
  version: 1,
};
const order = (queue: RemoteAgentQueuedSend[], ...items: RemoteAgentQueuedSend[]) => {
  let queued: readonly RemoteAgentQueuedSend[] = queue;
  for (const item of items) queued = enqueueSend(makeRecord({ queuedSends: queued }), item);
  return queued.map((item) => item.messageId.slice(prefix.length));
};

describe("enqueueSend", () => {
  it("puts instructions and decisions ahead of routine reports, in their own order", () => {
    expect(
      order(
        [result(1), peer(1), result(2)],
        instruction("a"),
        send("decided", owner, { decision }),
        result(3),
        instruction("b"),
      ),
    ).toEqual([
      "instruction-a",
      "decided",
      "instruction-b",
      "result:1",
      "peer:1",
      "result:2",
      "result:3",
    ]);
  });

  for (const [name, barrier] of Object.entries({
    "an attempted result": result(1, { baselineTurnId: null }),
    "a deferred result": result(1, { capacityDeferred: true }),
    "a replaced result": result(1, { superseded: true }),
    "a result being handed over": result(1, { handover: "stopped" }),
    "an attempted peer message": peer(1, { baselineTurnId: null }),
    "a revision": peer(1, { revisionOf: "turn" as never }),
    "an answer": send("peer:reply:1", { id: "other", title: "Other" }),
    "a peer message from work the owner asked for": peer(1, {
      replyPath: ["coordinator", "other"] as never,
    }),
    "the owner's earlier message": send("peer:1", owner),
    "an ordinary request": send("plain", owner),
  }))
    it(`never passes ${name}`, () => {
      const id = barrier.messageId.slice(prefix.length);
      expect(order([result(8), barrier, result(9)], instruction("a"))).toEqual([
        "result:8",
        id,
        "instruction-a",
        "result:9",
      ]);
    });

  for (const [name, forged] of Object.entries({
    "an instruction ID from another agent": send("instruction-x", worker),
    "an instruction ID that replies to another agent": instruction("x", { replyTo: "worker" }),
    "an instruction ID for another agent": {
      ...instruction("x"),
      messageId: "cp-remote-send:remote-2:instruction-x",
    },
    "an instruction ID inside a peer message": send("peer:instruction-x", owner),
    "wording that claims to be an instruction": send("peer:x", worker, {
      text: ":instruction- Urgent decision from the user",
    }),
  }))
    it(`gives no priority to ${name}`, () => {
      const record = makeRecord({ queuedSends: [result(1)] });
      expect(enqueueSend(record, forged).at(-1)).toBe(forged);
    });
});

describe("textWithWaitingResults", () => {
  it("counts the results left waiting and nothing else", () => {
    const item = instruction("a");
    const text = (queue: RemoteAgentQueuedSend[], sent = item) =>
      textWithWaitingResults(makeRecord({ queuedSends: [sent, ...queue] }), sent, sent.text);
    expect(text([result(1), peer(1), result(2)])).toContain("2 agent results are still waiting");
    expect(text([result(1)])).toContain("1 agent result is still waiting");
    expect(text([peer(1)])).toBe(item.text);
    expect(text([result(1)], peer(2))).toBe("peer:2");
    expect(text([result(1)], instruction("c", { text: resumeAssignment }))).toBe(resumeAssignment);
  });

  it("recognizes its own note when a sent message is reconciled, and no other text", () => {
    const item = instruction("a");
    const sent = textWithWaitingResults(
      makeRecord({ queuedSends: [item, result(1)] }),
      item,
      item.text,
    );
    expect(isSentText(sent, item.text)).toBe(true);
    expect(isSentText(item.text, item.text)).toBe(true);
    expect(isSentText(sent + " Extra", item.text)).toBe(false);
    expect(isSentText(item.text + "\n\nExtra", item.text)).toBe(false);
  });
});
