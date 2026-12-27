import type { EnvironmentThreadState } from "@cp/client-runtime/state/threads";
import { EnvironmentId, ThreadId } from "@cp/contracts";
import * as Notifications from "expo-notifications";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useThreadShells } from "../../state/entities";
import { getThreadVisitMap } from "../../state/thread-visits";
import { environmentThreads } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import { controlPlanePushData } from "../push/notificationRouting";
import { notificationRequestData } from "../push/notificationRequestData";
import {
  createForegroundPrefetch,
  createPrefetchQueue,
  isWarm,
  PREFETCH_PERSIST_GRACE_MS,
  PREFETCH_TIMEOUT_MS,
  type PrefetchTarget,
  selectPrefetchTargets,
  type ThreadWarmer,
} from "./threadPrefetch";

// Fork-owned. Warms likely threads when the app comes to the foreground and
// when a notification for a thread arrives or is tapped. See threadPrefetch.ts.

const atomWarmer: ThreadWarmer = {
  warm: (target) =>
    new Promise<void>((resolve) => {
      const atom = environmentThreads.stateAtom(target.environmentId, target.threadId);
      const release = appAtomRegistry.mount(atom);
      let finished = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (delayMs: number) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        unsubscribe?.();
        setTimeout(() => {
          release();
          resolve();
        }, delayMs);
      };
      const timeout = setTimeout(() => finish(0), PREFETCH_TIMEOUT_MS);
      unsubscribe = appAtomRegistry.subscribe(
        atom,
        (result) => {
          const state = Option.getOrNull(
            AsyncResult.value(result),
          ) as EnvironmentThreadState | null;
          if (state !== null && isWarm(state)) finish(PREFETCH_PERSIST_GRACE_MS);
        },
        { immediate: true },
      );
      if (finished) unsubscribe();
    }),
};

function pushTarget(request: Notifications.NotificationRequest): PrefetchTarget | null {
  const push = controlPlanePushData(notificationRequestData(request));
  if (push === null || typeof push.threadId !== "string" || push.threadId.length === 0) {
    return null;
  }
  return {
    environmentId: EnvironmentId.make(push.environmentId),
    threadId: ThreadId.make(push.threadId),
  };
}

export function ThreadPrefetchWorker() {
  const threads = useThreadShells();
  const projects = useProjects();
  const { environments } = useWorkspaceState();
  const loadedHosts = useMemo(() => {
    const hosts = new Set<EnvironmentId>();
    for (const thread of threads) hosts.add(thread.environmentId);
    return hosts;
  }, [threads]);
  const connectedKey = environments
    .filter(
      (environment) =>
        environment.connectionState === "connected" && loadedHosts.has(environment.environmentId),
    )
    .map((environment) => environment.environmentId)
    .sort()
    .join(",");
  const queue = useMemo(() => createPrefetchQueue(atomWarmer), []);

  const warm = useEffectEvent((connected: string, limit: number) => {
    queue.enqueue(
      selectPrefetchTargets({
        projects,
        threads,
        lastVisitedAtByKey: getThreadVisitMap(),
        connectedEnvironmentIds: new Set(connected.split(",") as EnvironmentId[]),
        nowMs: Date.now(),
        limit,
      }),
    );
  });
  const foreground = useRef<ReturnType<typeof createForegroundPrefetch> | null>(null);
  useEffect(() => {
    const pass = createForegroundPrefetch((connected, limit) => warm(connected, limit));
    foreground.current = pass;
    pass.setActive(AppState.currentState === "active");
    const subscription = AppState.addEventListener("change", (state) => {
      pass.setActive(state === "active");
    });
    return () => {
      subscription.remove();
      pass.setActive(false);
      foreground.current = null;
    };
  }, []);

  useEffect(() => {
    foreground.current?.setReady(connectedKey);
  }, [connectedKey]);

  // A notification about a thread: warm that thread first.
  useEffect(() => {
    const received = Notifications.addNotificationReceivedListener((notification) => {
      const target = pushTarget(notification.request);
      if (target !== null) queue.enqueue([target], { front: true });
    });
    const tapped = Notifications.addNotificationResponseReceivedListener((response) => {
      const target = pushTarget(response.notification.request);
      if (target !== null) queue.enqueue([target], { front: true });
    });
    return () => {
      received.remove();
      tapped.remove();
    };
  }, [queue]);

  return null;
}
