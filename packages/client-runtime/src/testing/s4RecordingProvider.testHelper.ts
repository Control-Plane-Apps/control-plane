import { expect } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRespondToRequestInput,
  type ProviderRespondToUserInputInput,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ThreadId,
  TurnId,
} from "@cp/contracts";
import { DateTime, Deferred, Effect, Exit, Fiber, Stream } from "effect";

type RecordedCall =
  | { method: "sendTurn"; input: ProviderSendTurnInput }
  | { method: "respondToRequest"; input: ProviderRespondToRequestInput }
  | { method: "respondToUserInput"; input: ProviderRespondToUserInputInput };

export function makeRecordingProvider({
  threadId,
  sessionId,
}: {
  threadId: ThreadId;
  sessionId: string;
}) {
  const calls: RecordedCall[] = [];
  const release = Deferred.makeUnsafe<void>();
  const completed: Fiber.Fiber<unknown, unknown>[] = [];
  const outcomes: Exit.Exit<unknown, unknown>[] = [];
  const driverKind = ProviderDriverKind.make("codex");
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const session: ProviderSession = {
    threadId,
    provider: driverKind,
    providerInstanceId: ProviderInstanceId.make("codex"),
    runtimeMode: "full-access",
    status: "running",
    cwd: "/reports",
    resumeCursor: { threadId: sessionId },
    createdAt: now,
    updatedAt: now,
  };
  const unsupported = () => Effect.die(new Error("Unexpected provider operation"));
  const service = {
    listSessions: () => Effect.succeed([session]),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" as const }),
    getInstanceInfo: (instanceId: ProviderInstanceId) =>
      Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: { driverKind, continuationKey: "codex:home:/shared-codex" },
      }),
    sendTurn: (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        calls.push({ method: "sendTurn", input });
        yield* Deferred.await(release);
        return { threadId: input.threadId, turnId: TurnId.make("s4-answer-turn") };
      }).pipe(
        Effect.onExit((exit) =>
          Effect.map(Effect.fiber, (fiber) => {
            completed.push(fiber);
            outcomes.push(exit);
          }),
        ),
      ),
    respondToRequest: (input: ProviderRespondToRequestInput) =>
      Effect.sync(() => {
        calls.push({ method: "respondToRequest", input });
      }),
    respondToUserInput: (input: ProviderRespondToUserInputInput) =>
      Effect.sync(() => {
        calls.push({ method: "respondToUserInput", input });
      }),
    startSession: unsupported,
    compactThread: unsupported,
    interruptTurn: unsupported,
    stopSession: unsupported,
    assertConversationRollbackSupported: unsupported,
    isSessionBusy: () => Effect.succeed(false),
    stopIdleSession: unsupported,
    rollbackConversation: unsupported,
    uploadFeedback: unsupported,
    streamEvents: Stream.empty,
  };

  return {
    service,
    calls,
    completed,
    release: Deferred.succeed(release, undefined).pipe(Effect.asVoid),
    assertAnswer(expected: { threadId: ThreadId; requestId: string; text: string }) {
      expect(outcomes.map(Exit.isSuccess)).toEqual([true]);
      // The engine owns request identity. Only the resulting message reaches sendTurn.
      expect(calls, `Delivery for ${expected.requestId}`).toMatchObject([
        { method: "sendTurn", input: { threadId: expected.threadId, input: expected.text } },
      ]);
    },
    assertEmpty() {
      expect(completed).toEqual([]);
      expect(calls).toEqual([]);
    },
  };
}
