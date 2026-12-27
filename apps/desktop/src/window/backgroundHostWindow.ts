import type * as Electron from "electron";

/**
 * Main windows recreated hidden after the person closed the last one, so the
 * app can keep hosting browser tabs. Until such a window is shown, anything
 * that needs a person's answer must treat it as if no window were open.
 */
const backgroundHostWindows = new WeakSet<Electron.BrowserWindow>();

export const markBackgroundHostWindow = (
  window: Electron.BrowserWindow,
  onFirstShow: () => void,
): void => {
  backgroundHostWindows.add(window);
  window.once("show", () => {
    backgroundHostWindows.delete(window);
    onFirstShow();
  });
};

export const isBackgroundHostWindow = (window: Electron.BrowserWindow): boolean =>
  backgroundHostWindows.has(window);
