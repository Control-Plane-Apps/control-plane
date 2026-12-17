import { assert, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { linkedQuestions, refreshBatchQuestions } from "./linkedQuestions.ts";
import { makeFakePeer, makePeerThread, makeRecord, TEST_NOW } from "./testFixtures.ts";

const worker = ThreadId.make("remote-1");
const recipient = ThreadId.make("coordinator");
const project = ProjectId.make("project-1");
const other = ThreadId.make("other");
const requestId = MessageId.make("request");
const turnId = TurnId.make("turn");
const binding = {
  requestId,
  turnId,
  recipient,
  machineId: "mini",
  projectId: ProjectId.make("peer-project"),
  peerCreatedAt: TEST_NOW,
};
const original = { kind: "agent" as const, threadId: recipient };
const detail = Effect.gen(function* () {
  const peer = makeFakePeer({ agentTurns: true });
  peer.threads.set(
    worker,
    makePeerThread(worker, {
      latestTurn: {
        turnId,
        state: "completed",
        requestedAt: TEST_NOW,
        startedAt: TEST_NOW,
        completedAt: TEST_NOW,
        assistantMessageId: null,
      },
    }),
  );
  peer.details.set(worker, {
    messages: [
      {
        id: requestId,
        turnId,
        role: "user",
        source: original,
        text: "Review",
        createdAt: TEST_NOW,
        updatedAt: TEST_NOW,
        streaming: false,
      },
    ],
    activities: [
      {
        id: EventId.make("ask"),
        turnId,
        kind: "user-input.requested",
        summary: "Review",
        createdAt: TEST_NOW,
        tone: "info",
        payload: {
          requestId: "q",
          responseMode: "message",
          questions: [{ question: "Proceed?" }, { question: "Proceed?" }],
        },
      },
    ],
  });
  return Option.getOrThrow(yield* peer.service.thread("mini", worker, 2));
});

it.effect("requires the original sender, latest assignment and exact completed turn evidence", () =>
  Effect.gen(function* () {
    const d = yield* detail;
    const request = d.thread.messages[0]!;
    const check = (source: typeof request.source) =>
      linkedQuestions(worker, binding, {
        ...d,
        thread: { ...d.thread, messages: [{ ...request, source }] },
      });
    assert.deepStrictEqual(check(original), ["Proceed?"]);
    assert.deepStrictEqual(check({ ...original, replyTo: recipient }), ["Proceed?"]);
    assert.deepStrictEqual(check({ ...original, replyTo: other }), []);
    assert.deepStrictEqual(check({ ...original, threadId: other }), []);
    assert.deepStrictEqual(check(undefined), []);
    assert.deepStrictEqual(
      linkedQuestions(worker, binding, { ...d, page: { ...d.page!, agentTurns: [] } }),
      [],
    );
    assert.deepStrictEqual(
      linkedQuestions(worker, binding, {
        ...d,
        page: {
          ...d.page!,
          agentTurns: [{ requestId, turnId: TurnId.make("wrong"), state: "completed" }],
        },
      }),
      [],
    );
    assert.deepStrictEqual(
      linkedQuestions(worker, binding, {
        ...d,
        thread: { ...d.thread, messages: [request, { ...request, id: MessageId.make("new") }] },
      }),
      [],
    );
    assert.deepStrictEqual(
      linkedQuestions(worker, binding, {
        ...d,
        thread: { ...d.thread, createdAt: "2026-09-28T12:00:00.000Z" },
      }),
      [],
    );
  }),
);

const member = (id: ThreadId) => ({
  messageId: MessageId.make(agentPushId(id, requestId)),
  threadId: recipient,
  source: {
    kind: "agent" as const,
    threadId: id,
    linkedResult: binding,
    linkedQuestions: { creator: recipient, workerCreatedAt: TEST_NOW, resultLength: 10 },
  },
});

it.effect("bounds a hung placement read and delivers the independent batch member once", () =>
  Effect.gen(function* () {
    const d = yield* detail;
    const item = member(worker);
    const lookup = refreshBatchQuestions(
      { thread: () => Effect.succeed(Option.some(d)) },
      { get: (id) => (id === other ? Effect.never : Effect.succeed(Option.some(makeRecord()))) },
      project,
      recipient,
      [member(other), item, item],
    );
    const fiber = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual((yield* Fiber.join(fiber)).filter(Boolean), [
      "Questions for the user from remote-1:\n- Proceed?",
    ]);
  }),
);

it.effect("rejects fallback recipients and placement changes during the peer read", () =>
  Effect.gen(function* () {
    const d = yield* detail;
    const item = member(worker);
    for (const replacement of [
      makeRecord({ createdAt: "2026-09-28T12:00:00.000Z", peerCreatedAt: TEST_NOW }),
      makeRecord({ homeProjectId: "another" }),
      makeRecord({
        inFlight: {
          messageId: "new",
          replyTo: recipient,
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        },
      }),
    ]) {
      let current = makeRecord();
      const result = yield* refreshBatchQuestions(
        {
          thread: () =>
            Effect.sync(() => {
              current = replacement;
              return Option.some(d);
            }),
        },
        { get: () => Effect.sync(() => Option.some(current)) },
        project,
        recipient,
        [item],
      );
      assert.deepStrictEqual(result, [""]);
    }
    const result = yield* refreshBatchQuestions(
      { thread: () => Effect.die("must not contact a fallback") },
      { get: () => Effect.succeed(Option.some(makeRecord())) },
      project,
      other,
      [{ ...item, threadId: other }],
    );
    assert.deepStrictEqual(result, [""]);
  }),
);
