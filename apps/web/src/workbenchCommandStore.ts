import { create } from "zustand";

export interface WorkbenchPanelCommands {
  browser?: (() => void) | undefined;
  terminal?: (() => void) | undefined;
  diff?: (() => void) | undefined;
  toggle: () => void;
}

/** The palette lives above the route and sidebar providers. Their mounted
 * owners supply the same actions and availability as their controls. */
export const useWorkbenchCommandStore = create<{
  panels: WorkbenchPanelCommands | null;
  sidebar: { open: boolean; toggle: () => void } | null;
}>(() => ({ panels: null, sidebar: null }));
