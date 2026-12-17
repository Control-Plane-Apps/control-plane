import { expect } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSession,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { Effect, Stream } from "effect";

import type { ProviderServiceShape } from "../../../server/src/provider/Services/ProviderService.ts";

type RecordedCall = {
  [K in "sendTurn" | "respondToRequest" | "respondToUserInput"]: {
    method: K;
    input: Parameters<ProviderServiceShape[K]>[0];
  };
}["sendTurn" | "respondToRequest" | "respondToUserInput"];

export function makeRecordingProvider({
  threadId,
  sessionId,
}: {
  threadId: ThreadId;
  sessionId: string;
}) {
  const calls: RecordedCall[] = [];
  const driverKind = ProviderDriverKind.make("codex");
  const now = new Date().toISOString();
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
  const service: ProviderServiceShape = {
    listSessions: () => Effect.succeed([session]),
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: { driverKind, continuationKey: "codex:home:/shared-codex" },
      }),
    sendTurn: (input) =>
      Effect.sync(() => {
        calls.push({ method: "sendTurn", input });
        return { threadId: input.threadId, turnId: TurnId.make("s4-answer-turn") };
      }),
    respondToRequest: (input) =>
      Effect.sync(() => {
        calls.push({ method: "respondToRequest", input });
      }),
    respondToUserInput: (input) =>
      Effect.sync(() => {
        calls.push({ method: "respondToUserInput", input });
      }),
    startSession: unsupported,
    compactThread: unsupported,
    interruptTurn: unsupported,
    stopSession: unsupported,
    assertConversationRollbackSupported: unsupported,
    rollbackConversation: unsupported,
    uploadFeedback: unsupported,
    streamEvents: Stream.empty,
  };

  return {
    service,
    calls,
    assertAnswer(expected: { threadId: ThreadId; requestId: string; text: string }) {
      // The engine owns request identity. Only the resulting message reaches sendTurn.
      expect(calls, `Delivery for ${expected.requestId}`).toMatchObject([
        { method: "sendTurn", input: { threadId: expected.threadId, input: expected.text } },
      ]);
    },
    assertEmpty() {
      expect(calls).toEqual([]);
    },
  };
}
