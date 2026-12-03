import type { ClaudePlanState } from "@t3tools/contracts";
import { claudePlanUsageText } from "@t3tools/client-runtime/claude-plans";

type Account = ClaudePlanState["accounts"][number];

export function describePlan(account: Account) {
  return [account.label, claudePlanUsageText(account)].filter(Boolean).join(", ");
}

export function projectsShortcut(accounts: readonly Account[], accountId: string | null) {
  if (accounts.length < 2) return null;
  const current = accounts.find((account) => account.id === accountId);
  const label = current?.label ?? "Default";
  const letters = Array.from(label.toLocaleUpperCase());
  const collision = accounts.some(
    (account) =>
      account !== current && account.label.toLocaleUpperCase().startsWith(letters[0] ?? ""),
  );
  const next =
    accounts.length === 2 && current ? accounts.find((account) => account !== current) : undefined;
  const tip = `Projects use ${current ? describePlan(current) : label}. ${next ? `Click to switch to ${describePlan(next)}.` : "Choose a plan."}`;
  return { badge: letters.slice(0, collision ? 2 : 1).join(""), next, tip, current };
}
