/**
 * Plain words for browser failures. Raw Electron and IPC error text never
 * reaches the page; it is kept only for the "Details" toggle.
 */

const LOAD_FAILURE_SENTENCES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ERR_INTERNET_DISCONNECTED$|^ERR_NETWORK_CHANGED$/, "Your connection dropped."],
  [/^ERR_(CONNECTION_)?TIMED_OUT$/, "The site took too long to respond."],
  [
    /^ERR_CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|FAILED)$|^ERR_EMPTY_RESPONSE$/,
    "The site didn\u2019t answer.",
  ],
  [/^ERR_NAME_NOT_RESOLVED$|^ERR_NAME_RESOLUTION_FAILED$/, "That address couldn\u2019t be found."],
  [/^ERR_ADDRESS_(INVALID|UNREACHABLE)$|^ERR_INVALID_URL$/, "That address can\u2019t be opened."],
  [/^ERR_CERT_|^ERR_SSL_|^ERR_BAD_SSL_/, "The site\u2019s security certificate isn\u2019t valid."],
  [/^ERR_TOO_MANY_REDIRECTS$/, "The site redirected too many times."],
  [
    /^ERR_(UNSAFE|INVALID)_REDIRECT$|^ERR_DISALLOWED_URL_SCHEME$|^ERR_UNKNOWN_URL_SCHEME$/,
    "The site sent the browser somewhere it can\u2019t open.",
  ],
  [/^ERR_BLOCKED_BY_/, "The page was blocked."],
  [/^ERR_HTTP_RESPONSE_CODE_FAILURE$/, "The site returned an error."],
  [/^ERR_PROXY_|^ERR_TUNNEL_/, "The proxy connection failed."],
];

/** One sentence that says why a page did not load, from its Chromium error name. */
export function loadFailureSentence(description: string): string {
  for (const [pattern, sentence] of LOAD_FAILURE_SENTENCES) {
    if (pattern.test(description)) return sentence;
  }
  return "The page didn\u2019t load.";
}

/** The technical line behind "Details" on the error page. */
export function loadFailureDetails(input: {
  readonly description: string;
  readonly code?: number | undefined;
}): string {
  const name = input.description.trim() || "ERR_FAILED";
  return input.code === undefined ? name : `${name} (${input.code})`;
}

const IPC_PREFIX = /^Error invoking remote method '[^']*':\s*/;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export interface OpenFailureText {
  /** Shown to the user. */
  readonly message: string;
  /** Technical text for the "Details" toggle, or null when there is none. */
  readonly details: string | null;
}

/** "Couldn't open <url>." plus, behind Details, what the desktop app reported. */
export function describeOpenFailure(url: string, error: unknown): OpenFailureText {
  const raw = errorText(error).replace(IPC_PREFIX, "").trim();
  const name = /\b(ERR_[A-Z0-9_]+)\b/.exec(raw)?.[1];
  const reason = name ? ` ${loadFailureSentence(name)}` : "";
  return {
    message: `Couldn\u2019t open ${url}.${reason}`,
    details: raw.length > 0 ? raw : null,
  };
}
