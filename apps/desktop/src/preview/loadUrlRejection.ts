/**
 * Electron's `webContents.loadURL` promise is stricter than the navigation it
 * starts. It rejects with ERR_ABORTED (-3) when a redirect or a later
 * navigation replaces it, and even when the previous page's unfinished load is
 * aborted after the new page has committed. It rejects with ERR_FAILED (-2)
 * whenever loading stops without a finish or fail event, for example after a
 * 204, a download, or a navigation cancelled before it committed. None of
 * those mean the page the user asked for failed to show.
 */
export type LoadUrlRejection =
  /** The navigation was superseded or a page committed: nothing to report. */
  | { readonly kind: "ignore" }
  /** The page really did not load: show the error page. */
  | { readonly kind: "failed"; readonly code: number; readonly description: string };

const ERR_ABORTED = -3;
const ERR_FAILED = -2;

function errnoOf(cause: unknown): number | null {
  if (typeof cause !== "object" || cause === null) return null;
  const errno = (cause as { errno?: unknown }).errno;
  return typeof errno === "number" && Number.isFinite(errno) ? errno : null;
}

function errorNameOf(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && /^ERR_[A-Z0-9_]+$/.test(code)) return code;
    const message = (cause as { message?: unknown }).message;
    const match = typeof message === "string" ? /\b(ERR_[A-Z0-9_]+)\b/.exec(message) : null;
    if (match?.[1]) return match[1];
  }
  return "ERR_FAILED";
}

export function classifyLoadUrlRejection(input: {
  readonly cause: unknown;
  /** A main-frame document committed after this loadURL started. */
  readonly committedSinceStart: boolean;
}): LoadUrlRejection {
  const errno = errnoOf(input.cause);
  if (errno === ERR_ABORTED) return { kind: "ignore" };
  if (input.committedSinceStart) return { kind: "ignore" };
  const code = errno ?? ERR_FAILED;
  return { kind: "failed", code, description: errorNameOf(input.cause) };
}
