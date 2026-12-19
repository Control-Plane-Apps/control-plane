import type { BrowserSearchEngine } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

const NAME_NOT_FOUND_ERRORS = new Set([
  "ERR_NAME_NOT_RESOLVED",
  "ERR_NAME_RESOLUTION_FAILED",
  "ERR_ADDRESS_INVALID",
  "ERR_INVALID_URL",
]);

const NOT_LISTENING_ERRORS = new Set([
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_CLOSED",
  "ERR_EMPTY_RESPONSE",
]);

export type PreviewUnreachableKind =
  /** The name does not resolve: a typo or a site that does not exist. */
  | { readonly kind: "missing"; readonly host: string }
  /** A local server, or a port on another machine, with nothing listening. */
  | { readonly kind: "stopped"; readonly address: string; readonly port: number }
  /** Anything else: the site exists but the page could not be opened. */
  | { readonly kind: "failed"; readonly host: string };

function hasExplicitPort(url: URL): boolean {
  return url.port.length > 0;
}

/** Sorts a failed load into the error page it should show. */
export function classifyUnreachable(input: {
  readonly url: string;
  readonly description: string;
}): PreviewUnreachableKind {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return { kind: "missing", host: input.url };
  }
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (isLoopbackHost(parsed.hostname)) {
    return { kind: "stopped", address: parsed.host, port };
  }
  if (NAME_NOT_FOUND_ERRORS.has(input.description)) {
    return { kind: "missing", host: parsed.hostname };
  }
  if (NOT_LISTENING_ERRORS.has(input.description) && hasExplicitPort(parsed)) {
    return { kind: "stopped", address: parsed.host, port };
  }
  return { kind: "failed", host: parsed.hostname };
}

const SEARCH_URL_PREFIX: Readonly<Record<BrowserSearchEngine, string>> = {
  google: "https://www.google.com/search?q=",
  duckduckgo: "https://duckduckgo.com/?q=",
  bing: "https://www.bing.com/search?q=",
  brave: "https://search.brave.com/search?q=",
};

/** Search URL for a raw query with the engine picked in Browser settings. */
export function previewSearchUrl(query: string, engine: BrowserSearchEngine): string {
  return `${SEARCH_URL_PREFIX[engine]}${encodeURIComponent(query.trim())}`;
}
