import { START_WAIT_MS, type PendingSend } from "@cp/client-runtime/state/turn-progress";
import { create } from "zustand";

import type { ChatMessage } from "./types";

/**
 * The newest message sent from each thread, from pressing send until the
 * server's copy shows in the timeline. It outlives the chat view, so coming
 * back to a thread mid-send still shows the message and its live line.
 */
export interface PendingThreadSend {
  readonly message: ChatMessage;
  readonly acceptedAt: string | null;
  readonly behindTurnId: PendingSend["behindTurnId"];
}

interface PendingSendStoreState {
  byThreadKey: Record<string, PendingThreadSend>;
  begin: (
    threadKey: string,
    message: ChatMessage,
    behindTurnId: PendingSend["behindTurnId"],
  ) => void;
  accept: (threadKey: string, messageId: ChatMessage["id"]) => void;
  /** Failed, or the server's copy arrived. A newer send is left alone. */
  finish: (threadKey: string, messageId: ChatMessage["id"]) => void;
}

export const usePendingSendStore = create<PendingSendStoreState>((set) => ({
  byThreadKey: {},
  begin: (threadKey, message, behindTurnId) =>
    set((state) => ({
      byThreadKey: {
        ...state.byThreadKey,
        [threadKey]: { message: withoutBlobPreviews(message), acceptedAt: null, behindTurnId },
      },
    })),
  accept: (threadKey, messageId) =>
    set((state) => {
      const send = state.byThreadKey[threadKey];
      if (send?.message.id !== messageId) return state;
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [threadKey]: { ...send, acceptedAt: new Date().toISOString() },
        },
      };
    }),
  finish: (threadKey, messageId) =>
    set((state) => {
      if (state.byThreadKey[threadKey]?.message.id !== messageId) return state;
      const { [threadKey]: _finished, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    }),
}));

/** The view's own copy of a send. An upload can finish after the view moved to another thread. */
export interface OptimisticMessage extends ChatMessage {
  readonly threadKey: string | null;
}

/** A thread's sends. The view's own copy wins, since it still has its previews. */
export function withPendingSend(
  optimistic: readonly OptimisticMessage[],
  pending: PendingThreadSend | undefined,
  threadKey: string | null,
): readonly ChatMessage[] {
  const own = optimistic.filter((message) => message.threadKey === threadKey);
  return !pending || own.some((message) => message.id === pending.message.id)
    ? own
    : [...own, pending.message];
}

/**
 * Whether the server's copy of the thread already holds this send. Nobody may
 * have been viewing the thread when it arrived, and by the time someone is, it
 * can be older than all the history that loads.
 */
export function hasLanded(
  { message, acceptedAt }: PendingThreadSend,
  serverMessages: readonly Pick<ChatMessage, "id" | "createdAt">[],
): boolean {
  if (serverMessages.some(({ id }) => id === message.id)) return true;
  const oldest = serverMessages[0];
  return (
    oldest !== undefined &&
    acceptedAt !== null &&
    Date.now() - Date.parse(acceptedAt) >= START_WAIT_MS &&
    Date.parse(oldest.createdAt) > Date.parse(message.createdAt)
  );
}

/** The view revokes its blob URLs when it moves to another thread. */
function withoutBlobPreviews(message: ChatMessage): ChatMessage {
  if (!message.attachments) return message;
  return {
    ...message,
    attachments: message.attachments.map((attachment) => {
      if (!("previewUrl" in attachment)) return attachment;
      const { previewUrl: _previewUrl, ...rest } = attachment;
      return rest;
    }),
  };
}
