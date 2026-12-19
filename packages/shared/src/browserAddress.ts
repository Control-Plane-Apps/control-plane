/**
 * What the in-app browser does with text typed into its address bar or new
 * tab search box: open it as a site, or search for it.
 *
 * Kept apart from `normalizePreviewUrl`, which the server, desktop and history
 * code use to normalize addresses they already know are URLs.
 */

import type { BrowserSearchEngine } from "@t3tools/contracts";

import { TOP_LEVEL_DOMAINS } from "./topLevelDomains.ts";

export type BrowserAddressTarget =
  | { readonly _tag: "Open"; readonly url: string }
  | { readonly _tag: "Search"; readonly url: string; readonly query: string }
  | { readonly _tag: "Invalid"; readonly message: string };

interface SearchEngineEndpoint {
  readonly label: string;
  readonly origin: string;
  readonly pathname: string;
}

const SEARCH_ENGINES: Readonly<Record<BrowserSearchEngine, SearchEngineEndpoint>> = {
  google: { label: "Google", origin: "https://www.google.com", pathname: "/search" },
  duckduckgo: { label: "DuckDuckGo", origin: "https://duckduckgo.com", pathname: "/" },
  bing: { label: "Bing", origin: "https://www.bing.com", pathname: "/search" },
  brave: { label: "Brave Search", origin: "https://search.brave.com", pathname: "/search" },
};

export function browserSearchEngineLabel(engine: BrowserSearchEngine): string {
  return SEARCH_ENGINES[engine].label;
}

export function browserSearchUrl(query: string, engine: BrowserSearchEngine): string {
  const endpoint = SEARCH_ENGINES[engine];
  return `${endpoint.origin}${endpoint.pathname}?q=${encodeURIComponent(query)}`;
}

/**
 * The search words of a results page from one of the supported engines, so
 * the address bar can show "boise weather" instead of the results URL.
 */
export function browserSearchQueryFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  for (const endpoint of Object.values(SEARCH_ENGINES)) {
    const engineHost = new URL(endpoint.origin).hostname.replace(/^www\./, "");
    if (host !== engineHost || parsed.pathname !== endpoint.pathname) continue;
    const query = parsed.searchParams.get("q")?.trim();
    return query ? query : null;
  }
  return null;
}

const SCHEME_PATTERN = /^([a-z][a-z\d+.-]*):\/\//i;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOST_PORT_PATTERN = /^([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.?)(?::(\d{1,5}))?$/u;
const IPV6_PORT_PATTERN = /^\[[\da-f:.]+\](?::(\d{1,5}))?$/i;
// Reserved names (RFC 6761, RFC 6762, ICANN .internal) that never appear in
// the root zone but are real on local networks: "mymac.local:3000".
const LOCAL_TOP_LEVEL_DOMAINS: ReadonlySet<string> = new Set([
  "localhost",
  "local",
  "internal",
  "test",
]);

/**
 * Decide what typed text means. Returns null for blank input.
 *
 * - "https://..." and "http://..." open exactly as typed.
 * - Anything with a space searches.
 * - A bare host opens when it is localhost, an IP address, has a port, is
 *   followed by a path ("test/"), or ends in a real top-level domain
 *   ("hometrace.co", but not "node.js"). Everything else searches.
 * - Local hosts open over http, public domains over https.
 */
export function resolveBrowserAddress(
  input: string,
  engine: BrowserSearchEngine,
): BrowserAddressTarget | null {
  const text = input.trim();
  if (text.length === 0) return null;

  const scheme = SCHEME_PATTERN.exec(text)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    if (scheme !== "http" && scheme !== "https") {
      return {
        _tag: "Invalid",
        message: `The browser only opens http and https addresses, not ${scheme} addresses.`,
      };
    }
    if (!URL.canParse(text)) {
      return { _tag: "Invalid", message: `"${text}" is not a valid address.` };
    }
    return { _tag: "Open", url: text };
  }

  const site = /\s/.test(text) ? null : siteUrl(text);
  if (site !== null) return { _tag: "Open", url: site };
  return { _tag: "Search", url: browserSearchUrl(text, engine), query: text };
}

function siteUrl(text: string): string | null {
  const hostEnd = text.search(/[/?#]/);
  const hostPart = hostEnd === -1 ? text : text.slice(0, hostEnd);
  const hasPath = hostEnd !== -1 && text[hostEnd] === "/";

  let local: boolean;
  let opens: boolean;
  const ipv6 = IPV6_PORT_PATTERN.exec(hostPart);
  if (ipv6) {
    local = true;
    opens = true;
  } else {
    const match = HOST_PORT_PATTERN.exec(hostPart);
    if (!match) return null;
    const host = match[1]!.toLowerCase().replace(/\.$/, "");
    const hasPort = match[2] !== undefined;
    const labels = host.split(".");
    const topLevel = labels.at(-1)!;
    const isIpv4 = IPV4_PATTERN.test(host) && labels.every((label) => Number(label) <= 255);
    const dotted = labels.length > 1;
    const localName = topLevel === "localhost" || (dotted && LOCAL_TOP_LEVEL_DOMAINS.has(topLevel));
    const publicName = dotted && !isIpv4 && TOP_LEVEL_DOMAINS.has(topLevel);
    local = isIpv4 || localName || !dotted || !publicName;
    opens = isIpv4 || localName || publicName || hasPort || hasPath;
  }
  if (!opens) return null;

  const candidate = `${local ? "http" : "https"}://${text}`;
  try {
    return new URL(candidate).href;
  } catch {
    return null;
  }
}

const MIN_SUGGESTION_QUERY_LENGTH = 2;
const MAX_SUGGESTION_QUERY_LENGTH = 200;

/**
 * The address bar text that may be sent for live search suggestions, or null
 * when nothing may leave the machine: under two characters, very long, or
 * anything that opens as an address (localhost, an IP, host:port, a domain,
 * a URL). Only text that would be searched anyway qualifies.
 */
export function browserSearchSuggestionQuery(input: string): string | null {
  const text = input.trim();
  if (text.length < MIN_SUGGESTION_QUERY_LENGTH || text.length > MAX_SUGGESTION_QUERY_LENGTH) {
    return null;
  }
  // The engine only shapes the results URL, which is not used here.
  return resolveBrowserAddress(text, "google")?._tag === "Search" ? text : null;
}
