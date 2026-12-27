import type { OrchestrationShellSnapshot, OrchestrationShellStreamEvent } from "@cp/contracts";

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
    case "project-status-changed": {
      const project = snapshot.projects.find((entry) => entry.id === event.projectId);
      if (!project?.assistant || snapshot.snapshotSequence !== event.baseSequence) return snapshot;
      const {
        statuses: existing = [],
        removedStatusVersion: _removed,
        ...assistant
      } = project.assistant;
      const changed = new Set(event.removed);
      for (const { status } of event.rows) {
        if (changed.has(status.id)) return snapshot;
        changed.add(status.id);
      }
      // Positions refer to the final projection, including remove/recreate
      // within one batch. Preserve untouched rows and their relative order.
      const statuses = existing.filter((row) => !changed.has(row.id));
      let previous = -1;
      for (const { index, status } of event.rows) {
        if (index <= previous || index > statuses.length) return snapshot;
        statuses.splice(index, 0, status);
        previous = index;
      }
      if (statuses.length !== event.count) return snapshot;
      return {
        ...snapshot,
        snapshotSequence: event.sequence,
        projects: upsertById(snapshot.projects, {
          ...project,
          assistant: {
            ...assistant,
            ...(statuses.length ? { statuses } : {}),
            ...(event.removedStatusVersion
              ? { removedStatusVersion: event.removedStatusVersion }
              : {}),
          },
        }),
      };
    }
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
