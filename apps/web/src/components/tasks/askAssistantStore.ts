import { create } from "zustand";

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
  readonly setPanelOpen: (open: boolean) => void;
  readonly setDraft: (draft: string) => void;
  readonly tag: (taskId: string | null) => void;
  readonly requestFocus: () => void;
  readonly consumeFocus: () => void;
  readonly sent: () => void;
}

export const useTasksAskStore = create<TasksAskState>((set) => ({
  panelOpen: false,
  draft: "",
  taggedTaskId: null,
  focusPending: false,
  setPanelOpen: (panelOpen) => set({ panelOpen, focusPending: true }),
  setDraft: (draft) => set({ draft }),
  tag: (taggedTaskId) => set({ taggedTaskId, focusPending: true }),
  requestFocus: () => set({ focusPending: true }),
  consumeFocus: () => set({ focusPending: false }),
  sent: () => set({ draft: "", taggedTaskId: null }),
}));
