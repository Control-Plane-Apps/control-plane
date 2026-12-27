/** Error method when Claude confirms it has no saved conversation for a cursor. */
export const CLAUDE_CONVERSATION_MISSING = "claude.resume.missing";

export const CLAUDE_CONVERSATION_MISSING_DETAIL =
  "Claude no longer has this conversation saved on this computer, so it cannot continue here. Start a new thread to carry on.";

/** Matches the CLI's own refusal. Timeouts and sign-in failures prove nothing about the transcript. */
export const isMissingClaudeConversation = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause))
    .toLowerCase()
    .includes("no conversation found with session id");

/**
 * Stands in for turns a recovered cursor knows nothing about. Older cursors use
 * null, which an undo may match to Claude's history. This one never matches.
 */
export const UNKNOWN_CLAUDE_TURNS = "unknown-turns";

/** A cursor rebuilt from a saved session ID alone. An undo on it is always refused. */
export const recoveredClaudeCursor = (resume: string) => ({
  resume,
  turnStartMessageIds: [UNKNOWN_CLAUDE_TURNS],
});
