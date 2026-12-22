import type { ProjectId } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type Snapshot = { readonly ids: readonly string[]; readonly paused?: string };
const idle: Snapshot = { ids: [] };
const active = new Map<ProjectId, Snapshot>();
const listeners = new Map<ProjectId, Set<(snapshot: Snapshot) => void>>();

function publish(projectId: ProjectId, snapshot: Snapshot) {
  if (snapshot.ids.length || snapshot.paused) active.set(projectId, snapshot);
  else active.delete(projectId);
  listeners.get(projectId)?.forEach((send) => send(snapshot));
}

export function setStatusUpdating(projectId: ProjectId, ids: readonly string[]): void {
  publish(projectId, { ...active.get(projectId), ids: [...new Set(ids)] });
}

/** Why the board is not being kept up to date, or undefined once it is again. */
export function setStatusPaused(projectId: ProjectId, paused: string | undefined): void {
  const { ids } = active.get(projectId) ?? idle;
  publish(projectId, paused ? { ids, paused } : { ids });
}

export function subscribeStatusUpdating(projectId: ProjectId) {
  return Stream.callback<Snapshot>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const group = listeners.get(projectId) ?? new Set<(snapshot: Snapshot) => void>();
        listeners.set(projectId, group);
        const send = (value: Snapshot) => Queue.offerUnsafe(queue, value);
        group.add(send);
        send(active.get(projectId) ?? idle);
        return () => {
          group.delete(send);
          if (!group.size) listeners.delete(projectId);
        };
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );
}
