import { useMemo, useRef, useState } from "react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValue } from "@effect/atom-react";
import {
  PROVIDER_DISPLAY_NAMES,
  resolveProviderInstanceEnabled,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { pickMeterProvider, type MeterPick } from "@t3tools/shared/usageMeterPick";
import { useClaudePlans } from "../../hooks/useClaudePlans";
import { usePrimarySettings } from "../../hooks/useSettings";
import { primaryServerProvidersAtom, serverEnvironment } from "../../state/server";
import { useUsage } from "../../state/usage";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import {
  formatResetIn,
  quotaWindows,
  selectedAccounts,
  shortWindowLabel,
} from "../usage/providerQuota";

type Plans = Pick<ReturnType<typeof useClaudePlans>, "state" | "selectedAccountIds"> & {
  error?: string | null;
  supported?: boolean;
};

export function enabledProviders(
  providers: readonly ServerProvider[],
  settings: Pick<UnifiedSettings, "providers" | "providerInstances">,
) {
  return providers.filter((provider) => {
    const instance = settings.providerInstances[provider.instanceId];
    if (instance) return resolveProviderInstanceEnabled(instance);
    const legacy: Record<string, { enabled: boolean }> = settings.providers;
    return String(provider.instanceId) === String(provider.driver)
      ? (legacy[provider.driver]?.enabled ?? provider.enabled)
      : provider.enabled;
  });
}

export function providerReadings(provider: ServerProvider, plans?: Plans) {
  const name = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const title = [name, provider.displayName !== name && provider.displayName]
    .filter(Boolean)
    .join(" · ");
  if (
    plans?.error ||
    (plans?.supported && !plans.state) ||
    (plans?.state && plans.state.instanceId !== provider.instanceId)
  ) {
    return [
      {
        driver: provider.driver,
        key: provider.instanceId,
        title,
        role: "",
        identity: plans.error ? "Account data out of date" : "Checking account",
        windows: quotaWindows(),
      },
    ];
  }
  if (plans?.state && plans.state.accounts.length > 1) {
    return selectedAccounts(plans.state.accounts, plans.selectedAccountIds).map(
      ({ account, role }) => ({
        driver: provider.driver,
        key: provider.instanceId,
        title,
        role,
        identity: account?.label ?? "Default",
        windows: quotaWindows(
          account?.signInState === "signedIn" ? account.usageLimits : undefined,
        ),
      }),
    );
  }
  return [
    {
      driver: provider.driver,
      key: provider.instanceId,
      title,
      role: "",
      identity: provider.auth.label ?? provider.auth.email?.replace(/^(.).*@/, "$1…@"),
      windows: quotaWindows(provider.usageLimits),
    },
  ];
}

type Reading = ReturnType<typeof providerReadings>[number];

const PROVIDER_COLORS: Record<string, string> = {
  claudeAgent: "#d97757",
  codex: "#4185de",
  antigravity: "#3f9b76",
  grok: "#8c74cc",
};
const providerColor = (driver?: string) => (driver && PROVIDER_COLORS[driver]) ?? "var(--primary)";

const RING_RADIUS = 7.6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** What the ring can show for one provider: the account Projects run on, when Claude has two plans. */
export function meterCandidate(readings: readonly Reading[]) {
  const reading = readings.find(({ role }) => role === "Projects") ?? readings[0];
  const driver = reading?.driver;
  return {
    driver: String(driver ?? ""),
    title: (driver && PROVIDER_DISPLAY_NAMES[driver]) ?? String(driver ?? ""),
    windows: reading?.windows ?? [],
  };
}

export type UsageRingState = MeterPick<ReturnType<typeof meterCandidate>> | null;

/** The trigger's label: "Usage, Claude 41% left", or "Usage, Claude out". */
export function ringLabel(pick: UsageRingState, enabledCount: number) {
  if (!enabledCount) return "Usage. No providers enabled.";
  if (!pick) return "Usage. No limits reported.";
  const name = pick.candidate.title;
  return pick.out
    ? "Usage, " + name + " out"
    : "Usage, " + name + " " + pick.remainingPct + "% left";
}

/** One ring, as on the Desk-Usage board: the provider's colour over a grey track, full red when out. */
function Ring({ pick }: { pick: UsageRingState }) {
  if (pick?.out)
    return <circle cx="10" cy="10" r={RING_RADIUS} className="stroke-(--bad)" data-out="" />;
  const filled = ((pick?.remainingPct ?? 0) / 100) * RING_CIRCUMFERENCE;
  return (
    <>
      <circle cx="10" cy="10" r={RING_RADIUS} className="stroke-[#e2e2e2] dark:stroke-[#333333]" />
      {filled > 0 ? (
        <circle
          cx="10"
          cy="10"
          r={RING_RADIUS}
          stroke={providerColor(pick?.driver)}
          strokeDasharray={filled.toFixed(2) + " " + RING_CIRCUMFERENCE.toFixed(2)}
          transform="rotate(-90 10 10)"
        />
      ) : null}
    </>
  );
}

export function usageLabel(readings: readonly Reading[]) {
  const summary = readings.map(({ title, role, identity, windows }) => {
    const first = windows[0];
    return [
      title,
      role,
      identity,
      first ? first.label + " " + first.remaining + "% left" : "Usage unavailable",
    ]
      .filter(Boolean)
      .join(", ");
  });
  return "Usage. " + (summary.join(". ") || "No providers enabled.");
}

/** One provider's block in the usage popover: its name, then a bar per limit window. */
export function UsageReading({ readings, now }: { readings: readonly Reading[]; now: number }) {
  return (
    <>
      {readings.map(({ key, driver, title, role, identity, windows }) => (
        <div key={key + role} className="contents">
          <div className="col-span-4 mt-3 flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate text-[13px] leading-[22px] font-medium text-foreground">
              {title}
              {role && " · " + role}
            </span>
            {identity && (
              <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">
                {identity}
              </span>
            )}
          </div>
          {!windows.length && (
            <p className="col-span-4 h-[22px] text-xs leading-[22px] text-muted-foreground">
              Usage unavailable
            </p>
          )}
          {windows.map((window) => (
            <div
              key={window.id}
              className="col-span-4 grid h-[22px] grid-cols-subgrid items-center text-xs"
            >
              <span className="min-w-0 truncate text-(--text-2)">
                {shortWindowLabel(window.label, window.duration)}
              </span>
              <span aria-hidden className="block h-1 overflow-hidden rounded-[3px] bg-(--selected)">
                <span
                  className="block h-full rounded-[3px]"
                  style={{ width: window.remaining + "%", backgroundColor: providerColor(driver) }}
                />
              </span>
              <span
                className={
                  window.remaining === 0
                    ? "text-right text-(--bad-text)"
                    : "text-right text-foreground"
                }
              >
                {window.remaining}%
              </span>
              <span className="text-right whitespace-nowrap text-muted-foreground">
                {window.reset ? (
                  <time dateTime={window.reset}>{formatResetIn(window.reset, now)}</time>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

// The popover mounts a second subscriber on open. Its initial read refreshes
// this instance's shared plan store, including the always-mounted footer ring.
function ClaudeReading({ provider, now }: { provider: ServerProvider; now: number }) {
  const plans = useClaudePlans(undefined, provider.instanceId);
  return <UsageReading readings={providerReadings(provider, plans)} now={now} />;
}

export function ProviderUsageButton({
  empty,
  label,
  ring,
  children,
  onOpen,
  failed,
}: {
  empty: boolean;
  label: string;
  ring: UsageRingState;
  children: (now: number) => React.ReactNode;
  onOpen?: () => void;
  failed?: boolean;
}) {
  const itemRef = useRef<HTMLLIElement>(null);
  // Reset countdowns are read against the moment the popover opened.
  const [now, setNow] = useState(() => Date.now());
  return (
    <SidebarMenuItem ref={itemRef} className="shrink-0">
      <Popover
        onOpenChange={(open, details) => {
          if (open) {
            setNow(Date.now());
            onOpen?.();
            return;
          }
          if (details.reason !== "outside-press" && details.reason !== "focus-out") return;
          const target =
            details.event instanceof FocusEvent
              ? details.event.relatedTarget
              : details.event.target;
          if (target instanceof Element && target.closest("[data-provider-usage-control]"))
            details.cancel();
        }}
      >
        <PopoverTrigger
          render={
            <SidebarMenuButton
              className="h-8 w-auto justify-center gap-[7px] rounded-2xl px-[9px] py-0 text-xs leading-4 data-[popup-open]:bg-(--selected)"
              aria-label={label}
            />
          }
        >
          <svg
            aria-hidden
            data-ring=""
            width="18"
            height="18"
            viewBox="0 0 20 20"
            fill="none"
            strokeWidth="2.2"
            strokeLinecap="round"
            className="block size-[18px] shrink-0"
          >
            <Ring pick={ring} />
          </svg>
          {ring ? (
            <span
              aria-hidden
              data-left=""
              className="text-xs leading-4 font-normal tabular-nums text-(--text-2)"
            >
              {ring.remainingPct}%
            </span>
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          // Opens over the sidebar's left edge, above the footer row, whatever sits beside the meter.
          anchor={() => itemRef.current?.parentElement ?? itemRef.current}
          alignOffset={10}
          sideOffset={4}
          className="w-[284px] max-w-[calc(100vw-20px)] rounded-[18px] bg-(--composer) shadow-(--shadow-pop)"
          viewportClassName="max-h-[min(var(--available-height),calc(100dvh-66px))] px-[15px] py-[13px] [--viewport-inline-padding:15px] tabular-nums"
        >
          <PopoverTitle className="flex items-center justify-between text-xs font-normal text-muted-foreground">
            <span>Usage left</span>
            <span>Resets in</span>
          </PopoverTitle>
          {failed && (
            <p role="status" className="mt-2 text-xs text-warning">
              Refresh failed. Readings may be out of date.
            </p>
          )}
          {empty && <p className="mt-3 text-xs text-muted-foreground">No providers enabled.</p>}
          <div className="mt-3 grid grid-cols-[56px_1fr_38px_50px] gap-x-2 [&>div:first-child>div:first-child]:mt-0">
            {children(now)}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

/** Token totals for the last 7 days, the cached query the Usage page also reads. */
function useUsageLast7Days() {
  const today = new Date().toDateString();
  const window = useMemo(() => makeWindow(7, new Date(today)), [today]);
  const { merged, isPending } = useUsage(window);
  return isPending ? null : merged.providers;
}

export function ProviderUsageShortcut() {
  const providers = useAtomValue(primaryServerProvidersAtom);
  const settings = usePrimarySettings();
  const enabled = enabledProviders(providers, settings);
  const environmentId = usePrimaryEnvironmentId();
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [failed, setFailed] = useState(false);
  // The ring reads the first Claude instance's plans, so two plans show the Projects one.
  const claude = enabled.find((provider) => provider.driver === "claudeAgent");
  const plans = useClaudePlans(undefined, claude?.instanceId);
  const usage7d = useUsageLast7Days();
  const ring = pickMeterProvider(
    usage7d,
    enabled.map((provider) =>
      meterCandidate(
        provider === claude ? providerReadings(provider, plans) : providerReadings(provider),
      ),
    ),
  );
  const onOpen = async () => {
    if (!environmentId || !enabled.length) return;
    const result = await refreshUsageLimits(environmentId, () =>
      refresh({ environmentId, input: {} }),
    );
    setFailed(result?._tag === "Failure");
  };
  return (
    <ProviderUsageButton
      empty={!enabled.length}
      label={ringLabel(ring, enabled.length)}
      ring={ring}
      failed={failed}
      onOpen={() => void onOpen()}
    >
      {(now) =>
        enabled.map((provider) =>
          provider.driver === "claudeAgent" ? (
            <ClaudeReading key={provider.instanceId} provider={provider} now={now} />
          ) : (
            <UsageReading
              key={provider.instanceId}
              readings={providerReadings(provider)}
              now={now}
            />
          ),
        )
      }
    </ProviderUsageButton>
  );
}
