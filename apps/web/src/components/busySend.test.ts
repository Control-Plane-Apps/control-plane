import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { useComposerDraftStore } from "../composerDraftStore";
import { retireConfirmedRetries, useQueuedMessageStore } from "../queuedMessageStore";
import { deriveTimelineEntries } from "../session-logic";
import type { ChatMessage } from "../types";
import { holdFailedFollowUp, mergeSentMessages } from "./ChatView.logic";
import { deriveMessagesTimelineRows } from "./chat/MessagesTimeline.logic";

describe("busy follow-ups", () => {
  for (const mode of ["queue", "steer"]) {
    it.each(["before", "after", "retry"])(
      "keeps one bubble when the echo arrives %s rejection (" + mode + ")",
      (order) => {
        const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make(mode + order));
        const key = scopedThreadKey(ref);
        const draft = useComposerDraftStore.getState();
        const queue = useQueuedMessageStore.getState();
        const prompt = "again";
        const createdAt = "2026-01-01T00:00:00Z";
        draft.setPrompt(ref, prompt);
        const snapshot = {
          prompt,
          createdAt,
          submissionIntent: "foreground" as const,
          images: [],
          files: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
        };
        const entry =
          mode === "queue" ? queue.enqueue(key, snapshot) : { ...snapshot, id: "steer" };
        draft.clearComposerContent(ref);
        const local: ChatMessage = {
          id: MessageId.make(entry.id),
          role: "user",
          text: prompt,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
          turnId: null,
        };
        const echo = { ...local, updatedAt: "2026-01-01T00:00:01Z" };
        const check = (confirmed: ChatMessage[], pending: ChatMessage[], expectedDraft = "") => {
          const rows = deriveMessagesTimelineRows({
            timelineEntries: deriveTimelineEntries(mergeSentMessages(confirmed, pending), [], []),
            queuedMessages: useQueuedMessageStore.getState().queuesByThreadKey[key] ?? [],
            isWorking: true,
            activeTurnStartedAt: createdAt,
            turnDiffSummaries: [],
            supportsConversationRollback: false,
          });
          expect(
            rows
              .filter((row) => row.kind === "queued-message" || row.kind === "message")
              .map((row) => row.id),
          ).toEqual([entry.id]);
          expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "").toBe(
            expectedDraft,
          );
          retireConfirmedRetries(key, confirmed);
        };
        if (mode === "queue") {
          check([], []);
          expect(queue.take(key, entry.id, null)).toBe(entry);
        }
        check([], [local]);
        if (order === "before") check([echo], [local]);
        expect(
          holdFailedFollowUp(key, mode === "queue" ? entry : undefined, mode === "steer", entry),
        ).toBe(true);
        check(order === "before" ? [echo] : [], []);
        draft.setPrompt(ref, "next draft");
        if (order === "retry") {
          expect(queue.take(key, entry.id, null)?.id).toBe(entry.id);
          check([], [local, { ...local }], "next draft");
        }
        check([echo], [local], "next draft");
        check([echo], [], "next draft");
        expect(queue.drain(key)).toEqual([]);
        const repeat = { ...local, id: MessageId.make("another") };
        expect(mergeSentMessages([echo], [local, repeat])).toEqual([echo, repeat]);
      },
    );
  }
});
