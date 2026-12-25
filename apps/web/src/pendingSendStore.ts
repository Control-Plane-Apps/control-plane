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
}

interface PendingSendStoreState {
  byThreadKey: Record<string, PendingThreadSend>;
  begin: (threadKey: string, message: ChatMessage) => void;
  accept: (threadKey: string, messageId: ChatMessage["id"]) => void;
  /** Failed, or the server's copy arrived. A newer send is left alone. */
  finish: (threadKey: string, messageId: ChatMessage["id"]) => void;
}

export const usePendingSendStore = create<PendingSendStoreState>((set) => ({
  byThreadKey: {},
  begin: (threadKey, message) =>
    set((state) => ({
      byThreadKey: {
        ...state.byThreadKey,
        [threadKey]: { message: withoutBlobPreviews(message), acceptedAt: null },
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
