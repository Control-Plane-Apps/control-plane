import type { ProjectId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type Snapshot = { readonly ids: readonly string[] };
const active = new Map<ProjectId, Snapshot>();
const listeners = new Map<ProjectId, Set<(snapshot: Snapshot) => void>>();

export function setStatusUpdating(projectId: ProjectId, ids: readonly string[]): void {
  const snapshot = { ids: [...new Set(ids)] };
  if (snapshot.ids.length) active.set(projectId, snapshot);
  else active.delete(projectId);
  listeners.get(projectId)?.forEach((send) => send(snapshot));
}

export function subscribeStatusUpdating(projectId: ProjectId) {
  return Stream.callback<Snapshot>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const group = listeners.get(projectId) ?? new Set<(snapshot: Snapshot) => void>();
        listeners.set(projectId, group);
        const send = (value: Snapshot) => Queue.offerUnsafe(queue, value);
        group.add(send);
        send(active.get(projectId) ?? { ids: [] });
        return () => {
          group.delete(send);
          if (!group.size) listeners.delete(projectId);
        };
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );
}
