import type { OrchestrationShellSnapshot, OrchestrationShellStreamEvent } from "@t3tools/contracts";

function upsertById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  next: T,
): ReadonlyArray<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }
  const updated = items.slice();
  updated[index] = next;
  return updated;
}

function removeById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  id: string,
): ReadonlyArray<T> {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) {
    return items;
  }
  const updated = items.slice();
  updated.splice(index, 1);
  return updated;
}

/**
 * Reduce a single shell stream event into an existing snapshot, returning a new
 * snapshot with the event's changes applied. This is a pure reducer that both
 * web and mobile can use to keep their local shell snapshot in sync.
 *
 * Returns the original snapshot reference unchanged if the event is not
 * recognized (forward-compatible).
 */
export function applyShellStreamEvent(
  snapshot: OrchestrationShellSnapshot,
  event: OrchestrationShellStreamEvent,
): OrchestrationShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "project-upserted":
      return {
        ...snapshot,
        projects: upsertById(snapshot.projects, event.project),
        snapshotSequence: event.sequence,
      };
    case "project-removed":
      return {
        ...snapshot,
        projects: removeById(snapshot.projects, event.projectId),
        snapshotSequence: event.sequence,
      };
    case "thread-upserted":
      return {
        ...snapshot,
        threads: upsertById(snapshot.threads, event.thread),
        snapshotSequence: event.sequence,
      };
    case "thread-removed":
      return {
        ...snapshot,
        threads: removeById(snapshot.threads, event.threadId),
        snapshotSequence: event.sequence,
      };
    case "task-upserted":
      return {
        ...snapshot,
        tasks: upsertById(snapshot.tasks ?? [], event.task),
        snapshotSequence: event.sequence,
      };
    case "task-removed":
      return {
        ...snapshot,
        tasks: removeById(snapshot.tasks ?? [], event.taskId),
        snapshotSequence: event.sequence,
      };
    case "task-intent-upserted": {
      const existing = snapshot.taskIntents ?? [];
      const index = existing.findIndex(
        (i) => i.horizon === event.intent.horizon && i.startsOn === event.intent.startsOn,
      );
      let taskIntents: ReadonlyArray<(typeof existing)[number]>;
      if (index === -1) {
        taskIntents = [...existing, event.intent];
      } else {
        const updated = existing.slice();
        updated.splice(index, 1);
        updated.push(event.intent);
        taskIntents = updated;
      }
      return {
        ...snapshot,
        taskIntents,
        snapshotSequence: event.sequence,
      };
    }
    case "task-intent-removed": {
      const existing = snapshot.taskIntents ?? [];
      const index = existing.findIndex(
        (i) => i.horizon === event.horizon && i.startsOn === event.startsOn,
      );
      if (index === -1) {
        return {
          ...snapshot,
          taskIntents: existing,
          snapshotSequence: event.sequence,
        };
      }
      const taskIntents = existing.slice();
      taskIntents.splice(index, 1);
      return {
        ...snapshot,
        taskIntents,
        snapshotSequence: event.sequence,
      };
    }
    default:
      return snapshot;
  }
}
