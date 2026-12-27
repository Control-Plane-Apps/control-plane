import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createThreadEnvironmentAtoms,
} from "@cp/client-runtime/state/threads";
import { parseThreadKey, threadKey } from "@cp/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@cp/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { atRestWhileUnchecked, threadStateAtRest } from "./savedContent";
import { environmentSnapshotAtom } from "./shell";

export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  environmentSnapshotAtom,
);
const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
const shownThreadStateAtom = (() => {
  const byThread = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return atRestWhileUnchecked(
      environmentThreads.stateAtom(environmentId, threadId),
      environmentId,
      threadStateAtRest,
    ).pipe(Atom.setIdleTTL(0));
  });
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    byThread(threadKey({ environmentId, threadId }));
})();
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(shownThreadStateAtom);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
});

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("web-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? shownThreadStateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  return Option.getOrElse(
    AsyncResult.value(result),
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
}

export const saveMissingThreadCopies = environmentThreads.saveMissingCopies;

export function peekCachedThread(environmentId: EnvironmentId, threadId: ThreadId) {
  return environmentThreads.peekThread(appAtomRegistry, environmentId, threadId);
}
