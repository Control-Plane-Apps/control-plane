import { useRouter, type RouterHistory } from "@tanstack/react-router";
import { useCallback } from "react";

import { isEditableElement } from "../../lib/editableElement";

export function shouldExitSettings(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat)
    return false;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  return (
    !isEditableElement(target) &&
    !target?.closest(
      'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-slot$="popup"]',
    )
  );
}

function isSettings(pathname: string) {
  // The legacy project URL redirects to Settings with a replace.
  return /^\/(settings(?:\/|$)|projects\/[^/]+\/?$)/.test(pathname);
}

// Keep the distance per entry so ordinary Back and Forward still visit Settings
// pages. Only trust entries observed by this router since the last page load.
const distances = new WeakMap<RouterHistory, Map<string, number>>();

export function trackSettingsHistory(history: RouterHistory) {
  const entries = new Map<string, number>();
  distances.set(history, entries);
  let previous = history.location;
  return history.subscribe(({ location, action }) => {
    const key = location.state.__TSR_key;
    const previousKey = previous.state.__TSR_key;
    if (action.type === "PUSH" || action.type === "REPLACE") {
      const previousDepth = previousKey ? entries.get(previousKey) : undefined;
      if (action.type === "REPLACE" && previousKey) entries.delete(previousKey);
      if (key && isSettings(location.pathname)) {
        if (action.type === "PUSH" && !isSettings(previous.pathname)) {
          entries.set(key, 1);
        } else if (previousDepth !== undefined) {
          entries.set(key, previousDepth + (action.type === "PUSH" ? 1 : 0));
        }
      }
    }
    previous = location;
  });
}

export function exitSettings(history: RouterHistory) {
  const key = history.location.state.__TSR_key;
  const depth = key && distances.get(history)?.get(key);
  if (depth) history.go(-depth);
  else history.replace("/");
}

export function useExitSettings() {
  const { history } = useRouter();
  return useCallback(() => exitSettings(history), [history]);
}
