import { assert, it } from "@effect/vitest";
import { EventId, MessageId, ThreadId, TurnId } from "@t3tools/contracts";
import { linkedQuestions } from "./linkedQuestions.ts";
import { makePeerThread, TEST_NOW } from "./testFixtures.ts";

const turnId = TurnId.make("assignment");
const requestId = MessageId.make("review");
const recipient = ThreadId.make("coordinator");
const worker = makePeerThread("worker", {
  latestTurn: {
    turnId,
    state: "completed",
    requestedAt: TEST_NOW,
    startedAt: TEST_NOW,
    completedAt: TEST_NOW,
    assistantMessageId: null,
  },
});
const binding = {
  turnId,
  requestId,
  recipient,
  machineId: "peer",
  projectId: worker.projectId,
  peerCreatedAt: worker.createdAt,
};

for (const kind of ["user-input.resolved", "user-input.expired"]) {
  it(`keeps only the pending question when ${kind} sorts before its request by ID`, () => {
    const questions = linkedQuestions(worker.id, binding, {
      snapshotSequence: 12,
      page: {
        snapshotSequence: 12,
        beforeCursor: null,
        hasMore: false,
        agentTurns: [{ requestId, turnId, state: "completed" }],
      },
      thread: {
        ...worker,
        deletedAt: null,
        proposedPlans: [],
        checkpoints: [],
        messages: [
          {
            id: requestId,
            turnId,
            role: "user",
            source: { kind: "agent", threadId: recipient },
            text: "Review",
            createdAt: TEST_NOW,
            updatedAt: TEST_NOW,
            streaming: false,
          },
        ],
        activities: [
          {
            id: EventId.make("z-request"),
            sequence: 10,
            createdAt: TEST_NOW,
            turnId,
            tone: "info",
            kind: "user-input.requested",
            summary: "Review",
            payload: {
              requestId: "closed",
              responseMode: "message",
              questions: [{ question: "Proceed?" }],
            },
          },
          {
            id: EventId.make("m-request"),
            sequence: 11,
            createdAt: TEST_NOW,
            turnId,
            tone: "info",
            kind: "user-input.requested",
            summary: "Timing",
            payload: {
              requestId: "pending",
              responseMode: "message",
              questions: [{ question: "When?" }],
            },
          },
          {
            id: EventId.make("a-close"),
            sequence: 12,
            createdAt: TEST_NOW,
            turnId: null,
            tone: "info",
            kind,
            summary: "Closed",
            payload: { requestId: "closed" },
          },
        ],
      },
    });
    assert.deepStrictEqual(questions, ["When?"]);
  });
}
