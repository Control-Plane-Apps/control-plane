/** Error method when Claude confirms it has no saved conversation for a cursor. */
export const CLAUDE_CONVERSATION_MISSING = "claude.resume.missing";

export const CLAUDE_CONVERSATION_MISSING_DETAIL =
  "Claude no longer has this conversation saved on this computer, so it cannot continue here. Start a new thread to carry on.";

/** Matches the CLI's own refusal. Timeouts and sign-in failures prove nothing about the transcript. */
export const isMissingClaudeConversation = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause))
    .toLowerCase()
    .includes("no conversation found with session id");
