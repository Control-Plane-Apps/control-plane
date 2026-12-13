import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { pickComposerMedia, type ComposerMediaSource } from "../lib/composerImages";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  countComposerDraftAttachmentsAfterSelection,
} from "./use-composer-drafts";

/** Keep the initiating draft and caret even if the picker outlives this screen. */
export async function attachComposerMedia(
  draftKey: string,
  source: ComposerMediaSource,
  maxVideoBytes?: number,
): Promise<string | null> {
  const insertion = captureComposerDraftInsertion(draftKey);
  const result = await pickComposerMedia({
    source,
    existingCount: countComposerDraftAttachmentsAfterSelection(draftKey, insertion),
    maxVideoBytes,
  });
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
}
