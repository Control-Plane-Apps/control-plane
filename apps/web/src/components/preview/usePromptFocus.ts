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
  const settledAtRef = useRef(0);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || !answerable) return;
    settledAtRef.current = Date.now() + SETTLE_MS;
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
      if (event.key !== "Enter" && event.key !== " ") return;
      const now = Date.now();
      if (now >= settledAtRef.current && !event.repeat) return;
      // Meant for the page, so it must not answer the question.
      settledAtRef.current = Math.max(settledAtRef.current, now + SETTLE_MS);
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
