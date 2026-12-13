import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { appAtomRegistry } from "./atom-registry";
import { pickComposerMedia, type ComposerMediaSource } from "../lib/composerImages";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  composerEditorGeneration,
  scheduleUnusedComposerAttachmentCleanup,
  countComposerDraftAttachmentsAfterSelection,
} from "./use-composer-drafts";

/** Keep the initiating draft and caret even if the picker outlives this screen. */
export async function attachComposerMedia(
  draftKey: string,
  source: ComposerMediaSource,
  maxFileBytes?: number,
): Promise<string | null> {
  // The provider can spend seconds downloading a file. Preserve editing
  // during that interval and never replace text selected after Paste.
  const documents = typeof source === "object" && "documents" in source ? source.documents : null;
  const insertion = documents
    ? { text: documents.text, start: documents.caret, end: documents.caret }
    : captureComposerDraftInsertion(draftKey);
  // Keep this draft's generation alive even if the picker outlives its screen.
  // A clear consumes the selection, including when the next text is identical.
  const generation = composerEditorGeneration(draftKey);
  const unmount = appAtomRegistry.mount(generation);
  const started = appAtomRegistry.get(generation);
  try {
    const result = await pickComposerMedia({
      source,
      existingCount: countComposerDraftAttachmentsAfterSelection(draftKey, insertion),
      maxFileBytes,
    });
    if (appAtomRegistry.get(generation) !== started) {
      scheduleUnusedComposerAttachmentCleanup(result.attachments);
      return null;
    }
    const rejected = appendComposerDraftAttachments(draftKey, result.attachments, {
      appendReference: true,
      insertion,
    });
    if (!rejected) return result.error;
    return [
      result.error,
      `Remove an attachment or context chip and try again. Each message can have up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} attachments.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  } finally {
    unmount();
  }
}
