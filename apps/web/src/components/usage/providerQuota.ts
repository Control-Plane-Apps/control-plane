import type { ClaudeAccount, ClaudePlanRole, ServerProviderUsageLimits } from "@t3tools/contracts";
import { limitsNotice, remainingPercent } from "@t3tools/shared/usageLimits";

export function quotaWindows(limits?: ServerProviderUsageLimits) {
  if (!limits || limitsNotice(limits)) return [];
  return limits.windows.map((window) => ({
    id: window.id,
    label: window.label,
    remaining: remainingPercent(window),
    reset: window.resetsAt,
    duration: window.windowDurationMins,
  }));
}

export function selectedAccounts(
  accounts: readonly ClaudeAccount[],
  ids: Record<ClaudePlanRole, string | null>,
) {
  const assistant = accounts.find((account) => account.id === ids.assistant);
  const projects = accounts.find((account) => account.id === ids.projects);
  if (assistant && assistant === projects) return [{ account: assistant, role: "" }];
  return [
    { account: assistant, role: "Assistant" },
    { account: projects, role: "Projects" },
  ];
}

export function quotaLabel(
  account: ClaudeAccount,
  stale = false,
  format: "full" | "compact" = "full",
) {
  if (account.signInState === "signedOut") return "Sign in required";
  if (stale) return "Usage out of date";
  const windows = quotaWindows(account.usageLimits);
  if (!windows.length) return "Usage unavailable";
  // Put exhausted limits first so even a narrow native select cannot imply the account is usable.
  windows.sort((a, b) => Number(b.remaining === 0) - Number(a.remaining === 0));
  if (format === "compact") {
    const summary = windows
      .slice(0, 2)
      .map(({ label, duration, remaining }) => {
        const short =
          label === "Session" && duration === 300 ? "5h" : label.replace(/^(\d+) hours?$/i, "$1h");
        return short + " " + remaining + "%";
      })
      .join(" · ");
    return summary + " left" + (windows.length > 2 ? " +" + (windows.length - 2) : "");
  }
  return windows.map((window) => window.label + " " + window.remaining + "% left").join(" · ");
}
