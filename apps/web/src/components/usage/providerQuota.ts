import type { ClaudeAccount, ClaudePlanRole, ServerProviderUsageLimits } from "@t3tools/contracts";
import { limitsNotice, remainingPercent } from "@t3tools/shared/usageLimits";

export function quotaWindows(limits?: ServerProviderUsageLimits) {
  if (!limits || limitsNotice(limits)) return [];
  return limits.windows.map((window) => ({
    id: window.id,
    label: window.label,
    remaining: remainingPercent(window),
    reset: window.resetsAt,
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
