import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../lib/storage";

// Fork-owned. The Tasks ask box's own state. It lives outside TasksPage so the
// open side panel and a half-typed question survive switching ranges or
// leaving Tasks and coming back. The conversation, the latest reply and its
// Undo come from the Assistant thread.

interface TasksAskState {
  readonly panelOpen: boolean;
  readonly draft: string;
  readonly taggedTaskId: string | null;
  /** Set by entry points outside the box (palette, "/", a row's ask button). */
  readonly focusPending: boolean;
  /** The reply the user closed (see `replyKey`), kept across launches. */
  readonly dismissedReply: string | null;
  readonly setPanelOpen: (open: boolean) => void;
  readonly setDraft: (draft: string) => void;
  readonly tag: (taskId: string | null) => void;
  readonly requestFocus: () => void;
  readonly consumeFocus: () => void;
  /** Clears the box after a send; the next reply shows even if the last was closed. */
  readonly sent: () => void;
  readonly dismissReply: (key: string) => void;
}

export const useTasksAskStore = create<TasksAskState>()(
  persist(
    (set) => ({
      panelOpen: false,
      draft: "",
      taggedTaskId: null,
      focusPending: false,
      dismissedReply: null,
      setPanelOpen: (panelOpen) => set({ panelOpen, focusPending: true }),
      setDraft: (draft) => set({ draft }),
      tag: (taggedTaskId) => set({ taggedTaskId, focusPending: true }),
      requestFocus: () => set({ focusPending: true }),
      consumeFocus: () => set({ focusPending: false }),
      sent: () => set({ draft: "", taggedTaskId: null, dismissedReply: null }),
      dismissReply: (dismissedReply) => set({ dismissedReply }),
    }),
    {
      name: "t3code:tasks-ask:v2",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ dismissedReply: state.dismissedReply }),
    },
  ),
);
