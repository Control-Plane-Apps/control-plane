import type { BrowserSearchEngine } from "@t3tools/contracts";
import {
  type BrowserAddressTarget,
  browserSearchEngineLabel,
  resolveBrowserAddress,
} from "@t3tools/shared/browserAddress";

export interface AddressSuggestionPage {
  readonly url: string;
  readonly title?: string | undefined;
}

/**
 * One row of the address bar dropdown, in display order: the typed text
 * first, then live search suggestions, then saved pages, then history, then
 * asking the agent.
 */
export type AddressSuggestion =
  | {
      readonly kind: "typed";
      readonly text: string;
      readonly target: BrowserAddressTarget;
      /** Right-hand hint: the engine name for a search, "Open" for a site. */
      readonly hint: string;
    }
  /** A live search suggestion. Chosen like typed text, so it may open as an address. */
  | { readonly kind: "search"; readonly text: string }
  | { readonly kind: "bookmark"; readonly page: AddressSuggestionPage }
  | { readonly kind: "history"; readonly page: AddressSuggestionPage }
  | { readonly kind: "ask"; readonly text: string };

const MAX_PAGE_MATCHES = 4;

export function buildAddressSuggestions(input: {
  readonly text: string;
  readonly engine: BrowserSearchEngine;
  readonly history: ReadonlyArray<AddressSuggestionPage>;
  /** Bookmarks arrive with the bookmarks work; empty until then. */
  readonly bookmarks?: ReadonlyArray<AddressSuggestionPage> | undefined;
}): AddressSuggestion[] {
  const text = input.text.trim();
  const target = resolveBrowserAddress(text, input.engine);
  if (target === null) return [];

  const rows: AddressSuggestion[] = [
    {
      kind: "typed",
      text,
      target,
      hint:
        target._tag === "Search"
          ? browserSearchEngineLabel(input.engine)
          : target._tag === "Open"
            ? "Open"
            : "",
    },
  ];
  const seen = new Set<string>();
  if (target._tag === "Open") seen.add(target.url);
  for (const page of matchingPages(input.bookmarks ?? [], text, seen)) {
    rows.push({ kind: "bookmark", page });
  }
  for (const page of matchingPages(input.history, text, seen)) {
    rows.push({ kind: "history", page });
  }
  rows.push({ kind: "ask", text });
  return rows;
}

const MAX_SEARCH_SUGGESTION_ROWS = 4;

/**
 * Puts live search suggestions right under the typed-text row, when that row
 * is a search. Suggestions that repeat the typed text are left out.
 */
export function withSearchSuggestions(
  rows: ReadonlyArray<AddressSuggestion>,
  suggestions: ReadonlyArray<string>,
): AddressSuggestion[] {
  const typed = rows[0];
  if (typed?.kind !== "typed" || typed.target._tag !== "Search" || suggestions.length === 0) {
    return [...rows];
  }
  const seen = new Set([typed.text.toLowerCase()]);
  const searchRows: AddressSuggestion[] = [];
  for (const suggestion of suggestions) {
    if (searchRows.length >= MAX_SEARCH_SUGGESTION_ROWS) break;
    const text = suggestion.trim();
    const key = text.toLowerCase();
    if (text.length === 0 || seen.has(key)) continue;
    seen.add(key);
    searchRows.push({ kind: "search", text });
  }
  return [typed, ...searchRows, ...rows.slice(1)];
}

/** Splits a suggestion into the typed prefix and the rest, which the dropdown bolds. */
export function splitCompletion(
  suggestion: string,
  typed: string,
): { prefix: string; completion: string } {
  const needle = typed.trim();
  if (needle.length > 0 && suggestion.toLowerCase().startsWith(needle.toLowerCase())) {
    return {
      prefix: suggestion.slice(0, needle.length),
      completion: suggestion.slice(needle.length),
    };
  }
  return { prefix: suggestion, completion: "" };
}

function matchingPages(
  pages: ReadonlyArray<AddressSuggestionPage>,
  text: string,
  seen: Set<string>,
): AddressSuggestionPage[] {
  const needle = text.toLowerCase();
  const matches: AddressSuggestionPage[] = [];
  for (const page of pages) {
    if (matches.length >= MAX_PAGE_MATCHES) break;
    if (seen.has(page.url)) continue;
    const haystack = `${page.title ?? ""} ${displayAddress(page.url)}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    seen.add(page.url);
    matches.push(page);
  }
  return matches;
}

/** "https://www.example.com/a/" reads as "example.com/a". */
export function displayAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.host.replace(/^www\./, "");
    const path = `${parsed.pathname}${parsed.search}`.replace(/\/$/, "");
    return `${host}${path}`;
  } catch {
    return url;
  }
}

/** "https://www.example.com/a" reads as "example.com". */
export function displayHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Splits `text` around the first case-insensitive match of `needle`, for bolding. */
export function splitMatch(
  text: string,
  needle: string,
): { before: string; match: string; after: string } {
  const index = needle.length === 0 ? -1 : text.toLowerCase().indexOf(needle.toLowerCase());
  if (index === -1) return { before: text, match: "", after: "" };
  return {
    before: text.slice(0, index),
    match: text.slice(index, index + needle.length),
    after: text.slice(index + needle.length),
  };
}

/**
 * The composer draft after "Ask Control Plane about ...": the text follows
 * the draft after one space, or on the next line when the draft ends a line.
 */
export function appendAskText(draft: string, text: string): string {
  if (draft.trim().length === 0) return text;
  const trimmed = draft.trimEnd();
  const endsLine = /\n[ \t]*$/.test(draft);
  return `${trimmed}${endsLine ? "\n" : " "}${text}`;
}
