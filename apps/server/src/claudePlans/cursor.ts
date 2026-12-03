export function claudeCursorAccount(cursor: unknown): string | undefined {
  return typeof cursor === "object" &&
    cursor !== null &&
    "claudeAccountId" in cursor &&
    typeof cursor.claudeAccountId === "string"
    ? cursor.claudeAccountId
    : undefined;
}
