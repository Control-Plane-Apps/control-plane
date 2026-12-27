import type { EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationLatestTurn,
  OrchestrationSession,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  OrchestrationThreadShell,
} from "@cp/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { primaryStartupAtom } from "../environments/primary/primaryStartup";

/**
 * Whether an environment's saved content shows before its server confirmed the
 * sign-in. It was true when saved, so nothing in it may look like it is
 * happening now.
 */
export const isUncheckedEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const startup = get(primaryStartupAtom);
    return startup.phase === "checking" && startup.environmentId === environmentId;
  }),
);

function atRest<
  T extends {
    readonly session: OrchestrationSession | null;
    readonly latestTurn: OrchestrationLatestTurn | null;
  },
>(thread: T): T {
  const { session, latestTurn } = thread;
  const live = session?.status === "running" || session?.status === "starting";
  const running = latestTurn?.state === "running";
  if (!live && !running) return thread;
  return {
    ...thread,
    session: live ? { ...session, status: "ready", activeTurnId: null } : session,
    latestTurn: running ? null : latestTurn,
  };
}

function shellAtRest(thread: OrchestrationThreadShell): OrchestrationThreadShell {
  const resting = atRest(thread);
  return resting.backgroundLiveness ? { ...resting, backgroundLiveness: null } : resting;
}

function threadAtRest(thread: OrchestrationThread): OrchestrationThread {
  const resting = atRest(thread);
  return resting.messages.some((message) => message.streaming)
    ? {
        ...resting,
        messages: resting.messages.map((message) =>
          message.streaming ? { ...message, streaming: false } : message,
        ),
      }
    : resting;
}

/** The snapshot with every thread at rest. For showing only, never for saving. */
export function snapshotAtRest(snapshot: OrchestrationShellSnapshot): OrchestrationShellSnapshot {
  return { ...snapshot, threads: snapshot.threads.map(shellAtRest) };
}

export function threadStateAtRest(state: EnvironmentThreadState): EnvironmentThreadState {
  return { ...state, data: Option.map(state.data, threadAtRest) };
}

/** Shows an environment's threads at rest until its server is checked. */
export function atRestWhileUnchecked<A, E>(
  source: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  environmentId: EnvironmentId,
  rest: (value: A) => A,
): Atom.Atom<AsyncResult.AsyncResult<A, E>> {
  return Atom.make((get) => {
    const result = get(source);
    return get(isUncheckedEnvironmentAtom(environmentId)) ? AsyncResult.map(result, rest) : result;
  });
}
