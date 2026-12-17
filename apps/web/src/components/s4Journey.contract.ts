import type { DispatchResult, OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import type { Context, Fiber } from "effect";
import type { PendingUserInput } from "@t3tools/client-runtime/pending-requests";
import type { createThreadEnvironmentAtoms } from "@t3tools/client-runtime/state/threads";
import type { AtomRegistry } from "effect/unstable/reactivity";
import type { makeRecordingProvider } from "./s4RecordingProvider.testHelper.ts";

type Destination = {
  threadId: ThreadId;
  pendingUserInputs: PendingUserInput[];
  frames: unknown[];
  commands: string[];
  recording:
    | undefined
    | Pick<ReturnType<typeof makeRecordingProvider>, "assertEmpty" | "assertAnswer">;
  events(): Promise<readonly OrchestrationEvent[]>;
  refresh(): Promise<PendingUserInput[]>;
  disconnect(): Promise<void>;
  disconnected(): boolean;
  resolve(): Promise<DispatchResult>;
  replace(): Promise<DispatchResult>;
  reconnect(): Promise<void>;
};
export type Connections = {
  home: Destination;
  peer: Destination;
  lookup(id: string): Destination | undefined;
  registry: AtomRegistry.AtomRegistry;
  command: ReturnType<typeof createThreadEnvironmentAtoms>["respondToUserInput"];
  drainRecordings(): Promise<void>;
};

export type JourneyFixture = {
  JourneyForks: Context.Reference<
    | {
        active: boolean;
        fibers: Fiber.Fiber<unknown, unknown>[];
      }
    | undefined
  >;
  withJourneyConnections: (
    record?: typeof makeRecordingProvider,
  ) => <A>(render: (connections: Connections) => Promise<A>) => Promise<A>;
};
