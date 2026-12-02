import { isGlobalAssistant, type ProjectAssistant } from "@t3tools/contracts";

export function isPhoneTaskDestination<
  P extends { readonly assistant?: ProjectAssistant | null | undefined },
>(project: P | undefined): project is P & { readonly assistant: ProjectAssistant } {
  return (
    project?.assistant != null &&
    project.assistant.archivedAt == null &&
    project.assistant.retiredAt == null
  );
}

/** A fresh Assistant prompt appends to its coordinator. A queued creation keeps its original thread. */
export function existingPhoneTaskThread(
  project: { readonly assistant?: ProjectAssistant | null | undefined },
  editingQueuedTask: boolean,
) {
  return !editingQueuedTask && isGlobalAssistant(project)
    ? project.assistant?.coordinatorThreadId
    : undefined;
}

/** Revalidate the stored destination against the latest shell before queueing a fresh turn. */
export function canSubmitPhoneDraft(
  liveProject: {
    readonly assistant?: ProjectAssistant | null | undefined;
    readonly environmentId: string;
    readonly id: string;
  } | null,
  draftProject: { readonly environmentId: string; readonly projectId: string } | undefined,
): boolean {
  return (
    isPhoneTaskDestination(liveProject ?? undefined) &&
    liveProject?.environmentId === draftProject?.environmentId &&
    liveProject?.id === draftProject?.projectId
  );
}
