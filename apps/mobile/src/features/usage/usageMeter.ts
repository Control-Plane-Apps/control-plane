import type { ClaudePlanState, ServerProviderUsageWindow } from "@t3tools/contracts";
import { limitsNotice, remainingPercent, type LimitAccount } from "@t3tools/shared/usageLimits";
import {
  meterWindowPhrase,
  pickMeterProvider,
  type MeterPick,
  type MeterUsageTotal,
} from "@t3tools/shared/usageMeterPick";

/**
 * What the usage meter, the Usage card, the Accounts sheet and the "Claude is
 * out" card all read: one entry per provider, each with its accounts and the
 * windows of the account that counts. An account's share left is its tightest
 * window, because that is the one that stops work.
 */

export interface MeterWindow {
  readonly key: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly remaining: number;
  readonly resetsAt: number | null;
}

export interface MeterAccount {
  readonly key: string;
  readonly label: string;
  /** Claude plan account id, set only when the account is a switchable plan. */
  readonly planAccountId: string | null;
  /** Tightest window's share left, or null when the account reports no limits. */
  readonly remaining: number | null;
  /** When the tightest window resets. */
  readonly resetsAt: number | null;
  readonly windows: readonly MeterWindow[];
  /** The Claude plan the Assistant and Projects run on now (Claude plans only). */
  readonly selected: boolean;
}

export interface MeterProvider {
  readonly driver: string;
  readonly label: string;
  readonly accounts: readonly MeterAccount[];
  /** The account the meter, Usage card and summaries describe. */
  readonly primary: MeterAccount;
  readonly remaining: number | null;
  readonly out: boolean;
  /** True when the provider's accounts are Claude plans the user can switch between. */
  readonly switchable: boolean;
}

const DRIVER_ORDER = ["claudeAgent", "codex", "antigravity", "grok", "cursor", "opencode"];

export const METER_DRIVER_LABEL: Readonly<Record<string, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  cursor: "Cursor",
  opencode: "OpenCode",
};

const KIND_LABEL: Record<ServerProviderUsageWindow["kind"], string> = {
  session: "Session",
  weekly: "Weekly",
  monthly: "Monthly",
  other: "Other",
};

const KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

function meterWindows(windows: readonly ServerProviderUsageWindow[]): readonly MeterWindow[] {
  const kindCounts = new Map<string, number>();
  for (const window of windows) {
    kindCounts.set(window.kind, (kindCounts.get(window.kind) ?? 0) + 1);
  }
  return [...windows]
    .sort((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind])
    .map((window) => ({
      key: `${window.kind}:${window.id}`,
      kind: window.kind,
      // Two windows of one kind (Antigravity's Gemini pools) keep their own names.
      label:
        window.kind !== "other" && (kindCounts.get(window.kind) ?? 0) === 1
          ? KIND_LABEL[window.kind]
          : window.label,
      remaining: remainingPercent(window),
      resetsAt: resetMillis(window),
    }));
}

function tightest(windows: readonly MeterWindow[]): MeterWindow | null {
  let result: MeterWindow | null = null;
  for (const window of windows) {
    if (!result || window.remaining < result.remaining) result = window;
  }
  return result;
}

function accountLabel(account: LimitAccount, driverLabel: string): string {
  if (account.planGroup) return account.planGroup.label;
  if (account.displayName) return account.displayName;
  if (account.plan) return account.plan;
  return driverLabel;
}

function fromWindows(input: {
  readonly key: string;
  readonly label: string;
  readonly planAccountId: string | null;
  readonly selected: boolean;
  readonly windows: readonly ServerProviderUsageWindow[];
}): MeterAccount {
  const windows = meterWindows(input.windows);
  const binding = tightest(windows);
  return {
    key: input.key,
    label: input.label,
    planAccountId: input.planAccountId,
    remaining: binding?.remaining ?? null,
    resetsAt: binding?.resetsAt ?? null,
    windows,
    selected: input.selected,
  };
}

function bestAccount(accounts: readonly MeterAccount[]): MeterAccount {
  return accounts.reduce((best, account) =>
    (account.remaining ?? -1) > (best.remaining ?? -1) ? account : best,
  );
}

/**
 * Providers in meter order (Claude, Codex, Antigravity, Grok, then the rest).
 * With two or more Claude plans the plans replace every other Claude read, and
 * the plan in use (the Projects choice on owners older than the global switch)
 * is the one the meter describes. The other plans stay in `accounts` only so
 * the "Claude is out" card can offer them; nothing lists their usage. For other drivers
 * with several accounts there is no choice to read, so the meter describes the
 * account with the most left.
 */
export function buildUsageMeter(
  accounts: readonly LimitAccount[],
  plans: ClaudePlanState | null,
): readonly MeterProvider[] {
  const usePlans = plans !== null && plans.accounts.length >= 2;
  const byDriver = new Map<string, MeterAccount[]>();
  const push = (driver: string, account: MeterAccount) => {
    const list = byDriver.get(driver);
    if (list) list.push(account);
    else byDriver.set(driver, [account]);
  };
  if (usePlans) {
    for (const plan of plans.accounts) {
      const limits = plan.usageLimits;
      push(
        "claudeAgent",
        fromWindows({
          key: `claudePlan:${plans.instanceId}:${plan.id}`,
          label: plan.label,
          planAccountId: plan.id,
          selected: plans.projects.accountId === plan.id,
          windows: limits && limitsNotice(limits) === null ? limits.windows : [],
        }),
      );
    }
  }
  for (const account of accounts) {
    const driver = String(account.driver);
    if (usePlans && driver === "claudeAgent") continue;
    const driverLabel = METER_DRIVER_LABEL[driver] ?? driver;
    push(
      driver,
      fromWindows({
        key: account.key,
        label: accountLabel(account, driverLabel),
        planAccountId: null,
        selected: false,
        windows: account.limits.windows,
      }),
    );
  }
  const rank = (driver: string) => {
    const index = DRIVER_ORDER.indexOf(driver);
    return index === -1 ? DRIVER_ORDER.length : index;
  };
  return [...byDriver]
    .sort(([left], [right]) => rank(left) - rank(right))
    .map(([driver, driverAccounts]) => {
      const switchable = usePlans && driver === "claudeAgent";
      const primary =
        (switchable ? driverAccounts.find((account) => account.selected) : undefined) ??
        bestAccount(driverAccounts);
      return {
        driver,
        label: METER_DRIVER_LABEL[driver] ?? driver,
        accounts: driverAccounts,
        primary,
        remaining: primary.remaining,
        out: primary.remaining === 0,
        switchable,
      };
    });
}

/** `2h 10m`, `3d 4h`, `5d`: a week or more away drops the hours. */
export function shortDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days >= 5 || (days > 0 && hours === 0)) return `${days}d`;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** "Claude 41% left, Codex 73% left" for the meter's accessibility label. */
export function meterSummary(providers: readonly MeterProvider[]): string {
  return providers
    .map((provider) =>
      provider.out
        ? `${provider.label} out`
        : provider.remaining === null
          ? `${provider.label} no limits reported`
          : `${provider.label} ${provider.remaining}% left`,
    )
    .join(", ");
}

/**
 * When the Claude plan in use is out: the plan, when it comes back, and the
 * plan with the most left to switch to (null when every plan is out).
 */
export function claudeOutSuggestion(providers: readonly MeterProvider[]): {
  readonly out: MeterAccount;
  readonly alternative: MeterAccount | null;
} | null {
  const claude = providers.find((provider) => provider.driver === "claudeAgent");
  if (!claude?.switchable || !claude.out) return null;
  const others = claude.accounts.filter(
    (account) => account.key !== claude.primary.key && (account.remaining ?? 0) > 0,
  );
  return {
    out: claude.primary,
    alternative: others.length > 0 ? bestAccount(others) : null,
  };
}

export interface AccountsSection {
  readonly key: string;
  /** Null for the shared section of single-account providers. */
  readonly title: string | null;
  readonly rows: ReadonlyArray<{
    readonly provider: MeterProvider;
    readonly account: MeterAccount;
    readonly label: string;
  }>;
}

/**
 * Accounts sheet layout: a titled section for each provider with two or more
 * accounts, then one untitled section with a row per single-account provider.
 * Switchable Claude plans count as one account: only the plan in use shows,
 * and its row opens the picker for the others.
 */
export function accountsSections(providers: readonly MeterProvider[]): readonly AccountsSection[] {
  const sections: AccountsSection[] = [];
  const singles: Array<AccountsSection["rows"][number]> = [];
  for (const provider of providers) {
    if (provider.switchable) {
      singles.push({
        provider,
        account: provider.primary,
        label: `${provider.label} ${provider.primary.label}`,
      });
    } else if (provider.accounts.length >= 2) {
      sections.push({
        key: provider.driver,
        title: provider.label,
        rows: provider.accounts.map((account) => ({ provider, account, label: account.label })),
      });
    } else {
      singles.push({ provider, account: provider.primary, label: provider.label });
    }
  }
  if (singles.length > 0) sections.push({ key: "@single", title: null, rows: singles });
  return sections;
}

/**
 * The provider the header ring shows (H0): most used in the last 7 days among
 * those that report limits, else the first with limits. Claude with two plans
 * reads the plan in use, the meter's primary account.
 */
export function pickMeterRing(
  providers: readonly MeterProvider[],
  usage7d: readonly MeterUsageTotal[] | null,
): MeterPick<{
  readonly driver: string;
  readonly windows: readonly MeterWindow[];
  readonly provider: MeterProvider;
}> | null {
  return pickMeterProvider(
    usage7d,
    providers.map((provider) => ({
      driver: provider.driver,
      windows: provider.primary.windows,
      provider,
    })),
  );
}

/** "Usage. Claude 41% left this week", or "Usage. Claude out", for VoiceOver. */
export function meterRingLabel(pick: ReturnType<typeof pickMeterRing>): string {
  if (!pick) return "Usage";
  const label = pick.candidate.provider.label;
  if (pick.out) return `Usage. ${label} out`;
  const phrase = meterWindowPhrase(pick.windowKind);
  return `Usage. ${label} ${pick.remainingPct}% left${phrase ? ` ${phrase}` : ""}`;
}
