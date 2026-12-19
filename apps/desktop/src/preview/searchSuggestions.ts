/**
 * Live search suggestions for the in-app browser's address bar, from Google's
 * public autocomplete endpoint.
 *
 * Runs in the main process with Node's fetch, which has no cookie jar and
 * shares nothing with the browser's sessions: no cookies, no credentials and
 * no referrer leave with the request. Only the typed text is sent, plus the
 * fixed parameters the endpoint needs. Any failure yields no suggestions.
 */

import { browserSearchSuggestionQuery } from "@t3tools/shared/browserAddress";

export const SEARCH_SUGGESTIONS_ENDPOINT = "https://suggestqueries.google.com/complete/search";
export const MAX_SEARCH_SUGGESTIONS = 4;
export const SEARCH_SUGGESTIONS_TIMEOUT_MS = 2_000;
const MAX_RESPONSE_CHARACTERS = 32_768;
const MAX_SUGGESTION_LENGTH = 200;

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function searchSuggestionsUrl(query: string): string {
  const url = new URL(SEARCH_SUGGESTIONS_ENDPOINT);
  // "firefox" answers with plain JSON: ["query", ["suggestion", ...]].
  url.searchParams.set("client", "firefox");
  url.searchParams.set("ie", "utf-8");
  url.searchParams.set("oe", "utf-8");
  url.searchParams.set("q", query);
  return url.href;
}

/** Up to four distinct suggestions from the endpoint's JSON, or none if it is malformed. */
export function parseSearchSuggestions(body: string, query: string): string[] {
  if (body.length > MAX_RESPONSE_CHARACTERS) return [];
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(payload) || !Array.isArray(payload[1])) return [];
  const typed = query.trim().toLowerCase();
  const seen = new Set<string>([typed]);
  const suggestions: string[] = [];
  for (const entry of payload[1] as unknown[]) {
    if (suggestions.length >= MAX_SEARCH_SUGGESTIONS) break;
    if (typeof entry !== "string") continue;
    const suggestion = entry.replace(/\s+/g, " ").trim();
    if (suggestion.length === 0 || suggestion.length > MAX_SUGGESTION_LENGTH) continue;
    const key = suggestion.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    suggestions.push(suggestion);
  }
  return suggestions;
}

export async function fetchSearchSuggestions(
  text: string,
  options: { readonly signal?: AbortSignal | undefined; readonly fetch?: Fetch | undefined } = {},
): Promise<string[]> {
  // Checked again here so no caller can send an address or an empty query.
  const query = browserSearchSuggestionQuery(text);
  if (query === null) return [];
  const signals = [AbortSignal.timeout(SEARCH_SUGGESTIONS_TIMEOUT_MS)];
  if (options.signal) signals.push(options.signal);
  try {
    const response = await (options.fetch ?? fetch)(searchSuggestionsUrl(query), {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) return [];
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_RESPONSE_CHARACTERS) return [];
    return parseSearchSuggestions(await response.text(), query);
  } catch {
    return [];
  }
}

/**
 * Keeps one request in flight per window: a newer request aborts the one it
 * replaces, so a slow answer for "bo" never lands after "boise".
 */
export function makeSearchSuggestionsService(fetchImpl?: Fetch) {
  const inFlight = new Map<number, AbortController>();
  return async (text: string, senderId: number): Promise<string[]> => {
    inFlight.get(senderId)?.abort();
    const controller = new AbortController();
    inFlight.set(senderId, controller);
    try {
      return await fetchSearchSuggestions(text, { signal: controller.signal, fetch: fetchImpl });
    } finally {
      if (inFlight.get(senderId) === controller) inFlight.delete(senderId);
    }
  };
}
