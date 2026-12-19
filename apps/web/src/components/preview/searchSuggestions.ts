import {
  type BrowserProfile,
  INCOGNITO_BROWSER_PROFILE_ID,
  findBrowserProfile,
} from "@t3tools/contracts";
import { browserSearchSuggestionQuery } from "@t3tools/shared/browserAddress";
import { useEffect, useMemo, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";

import { previewBridge } from "./previewBridge";

export const SEARCH_SUGGESTIONS_DEBOUNCE_MS = 150;
export const MAX_SEARCH_SUGGESTIONS = 4;

export type LoadSearchSuggestions = (query: string) => Promise<ReadonlyArray<string>>;

/**
 * The address bar's suggestion source, or undefined when nothing may be sent:
 * the setting is off, the tab is in an incognito profile, or there is no
 * desktop app to fetch through.
 */
export function searchSuggestionsLoader(input: {
  readonly enabled: boolean;
  readonly incognito: boolean;
  readonly bridge: { readonly getSearchSuggestions: LoadSearchSuggestions } | null;
}): LoadSearchSuggestions | undefined {
  const { bridge } = input;
  if (!input.enabled || input.incognito || bridge === null) return undefined;
  return (query) => bridge.getSearchSuggestions(query);
}

/** True for the built-in Incognito profile and any profile marked incognito. */
export function isIncognitoBrowserProfile(
  profiles: ReadonlyArray<BrowserProfile>,
  profileId: string,
): boolean {
  return (
    profileId === INCOGNITO_BROWSER_PROFILE_ID ||
    findBrowserProfile(profiles, profileId)?.kind === "incognito"
  );
}

/** The suggestion source for a tab in `profileId`, following the Search suggestions setting. */
export function useSearchSuggestionsLoader(
  profiles: ReadonlyArray<BrowserProfile>,
  profileId: string,
): LoadSearchSuggestions | undefined {
  const enabled = useClientSettings((settings) => settings.browserSearchSuggestions);
  const incognito = isIncognitoBrowserProfile(profiles, profileId);
  return useMemo(
    () => searchSuggestionsLoader({ enabled, incognito, bridge: previewBridge }),
    [enabled, incognito],
  );
}

/**
 * Asks for suggestions once typing pauses. Only the newest text counts: a
 * pending request is dropped when the text changes, and an answer for older
 * text is ignored. A failure reads as no suggestions.
 */
export function createSearchSuggestionsRequester(input: {
  readonly load: LoadSearchSuggestions;
  readonly onResult: (suggestions: ReadonlyArray<string>) => void;
  readonly delayMs?: number | undefined;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let currentQuery: string | null = null;

  const cancel = () => {
    generation += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  return {
    /** The address bar text, or null when the bar is not being typed in. */
    update(text: string | null) {
      const query = text === null ? null : browserSearchSuggestionQuery(text);
      if (query === currentQuery) return;
      currentQuery = query;
      cancel();
      if (query === null) {
        input.onResult([]);
        return;
      }
      const requestGeneration = generation;
      timer = setTimeout(() => {
        timer = undefined;
        const settle = (suggestions: ReadonlyArray<string>) => {
          if (requestGeneration !== generation) return;
          input.onResult(suggestions.slice(0, MAX_SEARCH_SUGGESTIONS));
        };
        input.load(query).then(settle, () => settle([]));
      }, input.delayMs ?? SEARCH_SUGGESTIONS_DEBOUNCE_MS);
    },
    dispose: cancel,
  };
}

const NO_SUGGESTIONS: ReadonlyArray<string> = [];

/**
 * Live suggestions for `text` (null while the bar is not being typed in).
 * Suggestions for a shorter or longer version of the same text stay up while
 * the next ones load, so rows don't blink on every keystroke.
 */
export function useSearchSuggestions(
  text: string | null,
  load: LoadSearchSuggestions | undefined,
): ReadonlyArray<string> {
  const query = text === null ? null : browserSearchSuggestionQuery(text);
  const [result, setResult] = useState<{
    readonly query: string;
    readonly suggestions: ReadonlyArray<string>;
  } | null>(null);

  useEffect(() => {
    if (!load || query === null) return;
    const requester = createSearchSuggestionsRequester({
      load,
      onResult: (suggestions) => setResult({ query, suggestions }),
    });
    requester.update(query);
    return requester.dispose;
  }, [load, query]);

  if (!load || query === null || result === null) return NO_SUGGESTIONS;
  const lowerQuery = query.toLowerCase();
  const lowerResult = result.query.toLowerCase();
  return lowerQuery.startsWith(lowerResult) || lowerResult.startsWith(lowerQuery)
    ? result.suggestions
    : NO_SUGGESTIONS;
}
