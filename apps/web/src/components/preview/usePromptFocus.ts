import { type KeyboardEvent, type RefObject, useLayoutEffect, useRef } from "react";

import { isEditableElement } from "~/lib/editableElement";

/** Marks the hidden field that sends typing to a page on another machine. */
export const PAGE_FIELD = { "data-shared-browser-field": "" } as const;
/** Marks what a question puts the focus on. */
export const PROMPT_FOCUS = { "data-prompt-focus": "" } as const;

/** A key pressed for the page can still arrive this long after its question opened. */
const SETTLE_MS = 500;

/**
 * Puts the focus on a page's question when it opens and back on the page when
 * it closes. Typing somewhere else in the app, like a message, is left alone.
 */
export function usePromptFocus(
  cardRef: RefObject<HTMLElement | null>,
  /** False while only someone else can answer. */
  answerable: boolean,
): { readonly onKeyDownCapture: (event: KeyboardEvent) => void } {
  const settledAtRef = useRef({ button: 0, field: 0 });

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || !answerable) return;
    const settledAt = Date.now() + SETTLE_MS;
    settledAtRef.current = { button: settledAt, field: settledAt };
    const { activeElement } = document;
    const typingElsewhere =
      isEditableElement(activeElement) && !activeElement.matches("[data-shared-browser-field]");
    if (!typingElsewhere) {
      card.querySelector<HTMLElement>("[data-prompt-focus]")?.focus({ preventScroll: true });
    }
    const panel = card.closest("[data-thread-key]");
    let used = card.contains(document.activeElement);
    const onFocusIn = () => {
      used = true;
    };
    card.addEventListener("focusin", onFocusIn);
    return () => {
      card.removeEventListener("focusin", onFocusIn);
      // A button that was turned off meanwhile leaves the focus on nothing.
      const { activeElement: last } = document;
      if (!used || !(last === null || last === document.body || card.contains(last))) return;
      panel
        ?.querySelector<HTMLElement>("[data-shared-browser-field]")
        ?.focus({ preventScroll: true });
    };
  }, [answerable, cardRef]);

  return {
    onKeyDownCapture: (event) => {
      const on = isEditableElement(event.target as Element) ? "field" : "button";
      // In a field, a space is part of the answer.
      if (event.key !== "Enter" && (event.key !== " " || on === "field")) return;
      const now = Date.now();
      const settledAt = settledAtRef.current;
      if (now >= settledAt[on] && !event.repeat) return;
      // Meant for the page, so it must not answer the question.
      if (on === "button") settledAt.button = Math.max(settledAt.button, now + SETTLE_MS);
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
