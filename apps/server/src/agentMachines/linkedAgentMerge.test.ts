import { assert, describe, it } from "vite-plus/test";
import type { RemoteAgentQueuedSend, RemoteAgentRecord } from "@cp/contracts";
import * as Struct from "effect/Struct";

import { pausedRecord } from "./linkedAgentCopy.ts";
import { mergeAgent } from "./linkedAgentMerge.ts";
import { makeRecord, TEST_NOW } from "./testFixtures.ts";

const send = (messageId: string, extra: Partial<RemoteAgentQueuedSend> = {}) => ({
  messageId,
  text: `Text of ${messageId}`,
  replyTo: "coordinator",
  queuedAt: TEST_NOW,
  ...extra,
});
const request = (messageId: string) => ({
  messageId,
  replyTo: "coordinator",
  sentAt: TEST_NOW,
  baselineTurnId: null,
  suppressed: false,
});
const receipt = (messageId: string) => ({ messageId, senderThreadId: "coordinator", text: "Do" });
const resultId = "push-1";
const resultSend = `cp-remote-send:remote-1:result:${resultId}`;

/** The older version found a paused copy of `copied`; the database had gone on to `saved`. */
const merge = (options: {
  copied?: Partial<RemoteAgentRecord>;
  saved?: Partial<RemoteAgentRecord>;
  older?: (file: RemoteAgentRecord) => RemoteAgentRecord;
  lateResults?: readonly string[];
}) => {
  const copied = makeRecord(options.copied);
  const saved = { ...copied, ...options.saved };
  const { record, differences } = mergeAgent({
    copied,
    kind: "paused",
    saved,
    file: (options.older ?? ((file) => file))(pausedRecord(copied, 7)),
    lateResults: new Set(options.lateResults),
    holdId: "cp-merge:1",
  });
  return { saved, record, told: differences.map((d) => `${d.outcome} ${d.detail}`) };
};
const cleared = (file: RemoteAgentRecord): RemoteAgentRecord => ({
  ...Struct.omit(file, ["waitId", "unreachableSince"]),
  lastResumedWaitId: file.waitId!,
});

describe("joining an agent after an older version", () => {
  for (const [name, older] of [
    ["left it alone", (file: RemoteAgentRecord) => file],
    ["cleared our hold", cleared],
    [
      "told the coordinator about our hold",
      (file: RemoteAgentRecord): RemoteAgentRecord => ({
        ...file,
        notifiedWaitId: file.waitId!,
        notifiedCoordinatorId: "coordinator",
        unreachableSince: TEST_NOW,
      }),
    ],
    [
      "dropped fields it does not know",
      (file: RemoteAgentRecord) => Struct.omit(file, ["availableSince"]),
    ],
  ] as const)
    it(`keeps everything when it ${name}`, () => {
      const { saved, record, told } = merge({
        copied: { availableSince: TEST_NOW, waitId: null },
        saved: { title: "Later", inFlight: null, peerReceipts: [receipt("p1")] },
        older,
      });
      assert.deepEqual(record, saved);
      assert.deepEqual(told, []);
    });

  it("collects the result of a request the older version did not know", () => {
    const { record, told } = merge({ saved: { inFlight: request("new") }, older: cleared });
    assert.strictEqual(record.inFlight?.messageId, "new");
    assert.lengthOf(told, 1);
    assert.match(told[0]!, /^result-collected/);
  });

  it("keeps the older version's newer request and asks for a check of ours", () => {
    const { record, told } = merge({
      saved: {
        inFlight: request("ours"),
        queuedSends: [send("m1"), send("m2", { baselineTurnId: null })],
        peerReceipts: [receipt("m1"), receipt("m2")],
      },
      older: (file) => ({ ...cleared(file), inFlight: request("theirs") }),
    });
    assert.strictEqual(record.inFlight?.messageId, "theirs");
    // Neither goes out after newer work. Only the one that was never sent can be sent again.
    assert.deepEqual(record.queuedSends, []);
    assert.deepEqual(
      record.peerReceipts?.map((r) => r.messageId),
      ["m2"],
    );
    assert.lengthOf(told, 3);
    assert.match(told[1]!, /^needs-check A message was not sent/);
    assert.match(told[2]!, /^needs-check A message may not have arrived/);
  });

  it("sends a waiting message when the older version gave the agent nothing", () => {
    const { record, told } = merge({ copied: { queuedSends: [send("m1")] }, older: cleared });
    assert.deepEqual(record.queuedSends, [send("m1")]);
    assert.match(told[0]!, /^sent-now .*"Text of m1"/);
  });

  it("does not send a decision again that the older version delivered", () => {
    const decision = {
      machine: "m",
      project: "p",
      created: TEST_NOW,
      peerCreated: TEST_NOW,
      answer: "yes",
      opened: TEST_NOW,
      status: "s",
      assignment: "a",
      version: 1,
    };
    const claimed = send("d1", { decision, decisionClaimed: true });
    for (const older of [
      // It listed the claimed decision, asked the machine and was done with it.
      (file: RemoteAgentRecord) => ({
        ...cleared(file),
        queuedSends: [],
        deliveredDecision: "yes",
      }),
      (file: RemoteAgentRecord) => ({
        ...cleared(file),
        queuedSends: [],
        reconciledDecisions: ["d1"],
      }),
    ])
      assert.deepEqual(merge({ copied: { queuedSends: [claimed] }, older }).record.queuedSends, []);
  });

  it("passes a waiting result on even after newer work, unless the older version did", () => {
    const waiting = send(resultSend, { sender: { id: "w", title: "Worker" } });
    const saved = { resultReceipts: [resultId], queuedSends: [waiting] };
    const busy = (file: RemoteAgentRecord) => ({ ...cleared(file), inFlight: request("theirs") });
    const missed = merge({ saved, older: busy, lateResults: [resultId] });
    assert.deepEqual(missed.record.queuedSends, [waiting]);
    assert.match(missed.told[0]!, /^sent-now A result from "Worker"/);
    const collected = merge({
      saved,
      older: (file) => ({ ...busy(file), resultReceipts: [resultId] }),
      lateResults: [resultId],
    });
    assert.deepEqual(collected.record.queuedSends, []);
    assert.deepEqual(collected.record.resultReceipts, [resultId]);
  });

  it("joins receipts of both sides and never loses one", () => {
    const { record } = merge({
      copied: { peerReceipts: [receipt("p1")], resultReceipts: ["r1"] },
      saved: { peerReceipts: [receipt("p1"), receipt("p2")], resultReceipts: ["r1", "r2"] },
      older: (file) => ({
        ...cleared(file),
        peerReceipts: [receipt("p1"), receipt("p3")],
        resultReceipts: ["r1", "r3"],
      }),
    });
    assert.deepEqual(
      record.peerReceipts?.map((r) => r.messageId),
      ["p1", "p2", "p3"],
    );
    assert.deepEqual(record.resultReceipts, ["r1", "r2", "r3"]);
  });

  it("takes the older version's stop, settle and owner", () => {
    const { record } = merge({
      saved: { title: "Ours" },
      older: (file) => ({
        ...cleared(file),
        state: "settled",
        endedAt: TEST_NOW,
        creatorThreadId: "new-owner",
      }),
    });
    assert.include(record, { title: "Ours", state: "settled", creatorThreadId: "new-owner" });
  });

  it("puts an agent on hold that both sides moved somewhere else", () => {
    const { record, told } = merge({
      saved: { machineId: "office-1", peerCreatedAt: "2026-12-27T10:00:00.000Z" },
      older: (file) => ({ ...cleared(file), machineId: "office-2", machineLabel: "Office 2" }),
    });
    assert.strictEqual(record.waitId, "cp-merge:1");
    assert.isTrue(told.some((line) => line.startsWith("on-hold")));
  });
});
