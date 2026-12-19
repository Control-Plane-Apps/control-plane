/**
 * Which provider the single usage ring shows, on desktop and on the phone.
 *
 * The ring follows the provider used most in the last 7 days (by tokens, from
 * `server.getUsageSummary`), among the providers that report limits. Until
 * that summary answers, or when it is empty or failed, it falls back to the
 * first provider with limits in meter order (Claude first). It shows the
 * window that runs out first: the one with the least left.
 *
 * Pure, so both clients share the rule and its tests (decision N12, default).
 *
 * @module usageMeterPick
 */
import type { ServerProviderUsageWindow, UsageProviderKind } from "@t3tools/contracts";

export type MeterWindowKind = ServerProviderUsageWindow["kind"];

/** One window as both clients already read it: its kind and the share left, 0..100. */
export interface MeterPickWindow {
  readonly kind: MeterWindowKind;
  readonly remaining: number;
}

/**
 * A provider the ring could show. For Claude with two plans, pass the Projects
 * plan's windows. An empty `windows` means the provider reports no limits.
 */
export interface MeterCandidate {
  readonly driver: string;
  readonly windows: readonly MeterPickWindow[];
}

/** 7-day token totals per usage provider, e.g. `MergedUsage.providers`. */
export interface MeterUsageTotal {
  readonly provider: UsageProviderKind;
  readonly totalTokens: number;
}

export interface MeterPick<C extends MeterCandidate = MeterCandidate> {
  readonly driver: string;
  readonly candidate: C;
  /** Share left on the window that runs out first, 0..100. */
  readonly remainingPct: number;
  readonly windowKind: MeterWindowKind;
  readonly out: boolean;
  /** "usage" when the 7-day totals chose it, "fallback" otherwise. */
  readonly source: "usage" | "fallback";
}

/** Fallback and tie-break order. */
export const METER_DRIVER_ORDER: readonly string[] = [
  "claudeAgent",
  "codex",
  "antigravity",
  "grok",
  "cursor",
  "opencode",
];

/** Usage summaries name providers by kind; limits name them by driver. */
const USAGE_KIND_DRIVER: Readonly<Record<UsageProviderKind, string>> = {
  claude: "claudeAgent",
  codex: "codex",
  grok: "grok",
};

function driverRank(driver: string): number {
  const index = METER_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? METER_DRIVER_ORDER.length : index;
}

/** The window with the least left. On a tie the earlier window wins. */
function tightestWindow(windows: readonly MeterPickWindow[]): MeterPickWindow | null {
  let result: MeterPickWindow | null = null;
  for (const window of windows) {
    if (!result || window.remaining < result.remaining) result = window;
  }
  return result;
}

/**
 * @param usage7d 7-day token totals, or null while the summary is loading or
 *   after it failed.
 * @param candidates every provider the client knows, in any order.
 * @returns null when no provider reports limits.
 */
export function pickMeterProvider<C extends MeterCandidate>(
  usage7d: readonly MeterUsageTotal[] | null,
  candidates: readonly C[],
): MeterPick<C> | null {
  const withLimits = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.windows.length > 0)
    .sort(
      (left, right) =>
        driverRank(left.candidate.driver) - driverRank(right.candidate.driver) ||
        left.index - right.index,
    )
    .map(({ candidate }) => candidate);
  if (withLimits.length === 0) return null;

  const tokens = new Map<string, number>();
  for (const total of usage7d ?? []) {
    const driver = USAGE_KIND_DRIVER[total.provider];
    if (driver === undefined) continue;
    tokens.set(driver, (tokens.get(driver) ?? 0) + Math.max(0, total.totalTokens));
  }

  let chosen: C | undefined;
  let chosenTokens = 0;
  for (const candidate of withLimits) {
    const used = tokens.get(candidate.driver) ?? 0;
    // Strictly more: ties keep the earlier provider in meter order.
    if (used > chosenTokens) {
      chosen = candidate;
      chosenTokens = used;
    }
  }
  const source = chosen === undefined ? "fallback" : "usage";
  const candidate = chosen ?? withLimits[0]!;
  const window = tightestWindow(candidate.windows)!;
  const remainingPct = Math.max(0, Math.min(100, Math.round(window.remaining)));
  return {
    driver: candidate.driver,
    candidate,
    remainingPct,
    windowKind: window.kind,
    out: remainingPct === 0,
    source,
  };
}

/** "this week" for the phone's spoken label; empty when the window has no plain name. */
export function meterWindowPhrase(kind: MeterWindowKind): string {
  switch (kind) {
    case "session":
      return "this session";
    case "weekly":
      return "this week";
    case "monthly":
      return "this month";
    default:
      return "";
  }
}
