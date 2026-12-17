export function isStaleUserInputFailure(message: string) {
  const detail = message.toLowerCase();
  return (
    detail.includes("stale pending user-input request") ||
    detail.includes("unknown pending user-input request") ||
    detail.includes("unknown pending user input request") ||
    detail.includes("unknown pending codex user input request")
  );
}
