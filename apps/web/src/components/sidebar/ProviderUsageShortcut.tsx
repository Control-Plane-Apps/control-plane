import { useRef, useState } from "react";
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
import { useClaudePlans } from "../../hooks/useClaudePlans";
import { usePrimarySettings } from "../../hooks/useSettings";
import { primaryServerProvidersAtom, serverEnvironment } from "../../state/server";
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
  grok: "#8c74cc",
};
const providerColor = (driver?: string) => (driver && PROVIDER_COLORS[driver]) ?? "var(--primary)";

/** Rings from the outside in, one per provider, as on the Desk-Usage board. */
const RING_RADII = [8.7, 5.8, 2.9] as const;
export const MAX_USAGE_RINGS = RING_RADII.length;

/** The tightest limit across a provider's readings: what the ring shows. */
export function ringRemaining(readings: readonly Reading[]) {
  const values = readings.flatMap((reading) => reading.windows.map((window) => window.remaining));
  return values.length ? Math.min(...values) : undefined;
}

function Ring({
  index,
  driver,
  remaining,
}: {
  index: number;
  driver?: string | undefined;
  remaining?: number | undefined;
}) {
  const radius = RING_RADII[index];
  if (radius === undefined) return null;
  const circumference = 2 * Math.PI * radius;
  const filled = ((remaining ?? 0) / 100) * circumference;
  return (
    <>
      <circle
        cx="10"
        cy="10"
        r={radius}
        className={
          remaining === 0 ? "stroke-(--bad)" : "stroke-black/[0.11] dark:stroke-white/[0.16]"
        }
      />
      {remaining ? (
        <circle
          cx="10"
          cy="10"
          r={radius}
          stroke={providerColor(driver)}
          strokeDasharray={filled.toFixed(2) + " " + circumference.toFixed(2)}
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
              <span
                aria-hidden
                className={
                  window.remaining === 0
                    ? "block h-1 overflow-hidden rounded-[3px] outline outline-offset-[-1px] outline-(--bad)"
                    : "block h-1 overflow-hidden rounded-[3px] bg-(--selected)"
                }
              >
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

export type UsageView = { kind: "ring"; index: number } | { kind: "list"; now: number };

export function ReadingView({ readings, view }: { readings: readonly Reading[]; view: UsageView }) {
  if (view.kind === "ring")
    return (
      <Ring index={view.index} driver={readings[0]?.driver} remaining={ringRemaining(readings)} />
    );
  return <UsageReading readings={readings} now={view.now} />;
}

// The popover mounts a second subscriber on open. Its initial read refreshes
// this instance's shared plan store, including the always-mounted footer rings.
function ClaudeReading({ provider, view }: { provider: ServerProvider; view: UsageView }) {
  const plans = useClaudePlans(undefined, provider.instanceId);
  return <ReadingView readings={providerReadings(provider, plans)} view={view} />;
}

export function ProviderUsageButton({
  empty,
  label,
  children,
  onOpen,
  failed,
}: {
  empty: boolean;
  label: string;
  children: (view: UsageView) => React.ReactNode;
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
              size="icon"
              className="size-8 justify-center rounded-full p-0 data-[popup-open]:bg-(--selected)"
              aria-label={label}
            />
          }
        >
          <svg
            aria-hidden
            width="18"
            height="18"
            viewBox="0 0 20 20"
            fill="none"
            strokeWidth="1.9"
            strokeLinecap="round"
            className="block shrink-0"
          >
            {empty ? <Ring index={0} /> : children({ kind: "ring", index: 0 })}
          </svg>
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
          <div className="mt-3 grid grid-cols-[minmax(56px,max-content)_1fr_38px_50px] gap-x-2 [&>div:first-child>div:first-child]:mt-0">
            {children({ kind: "list", now })}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

export function ProviderUsageShortcut() {
  const providers = useAtomValue(primaryServerProvidersAtom);
  const settings = usePrimarySettings();
  const enabled = enabledProviders(providers, settings);
  const environmentId = usePrimaryEnvironmentId();
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [failed, setFailed] = useState(false);
  const onOpen = async () => {
    if (!environmentId || !enabled.length) return;
    const result = await refreshUsageLimits(environmentId, () =>
      refresh({ environmentId, input: {} }),
    );
    setFailed(result?._tag === "Failure");
  };
  const label =
    "Usage. " +
    (enabled.length
      ? enabled
          .map((provider) => PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.displayName)
          .join(", ")
      : "No providers enabled.");
  return (
    <ProviderUsageButton
      empty={!enabled.length}
      label={label}
      failed={failed}
      onOpen={() => void onOpen()}
    >
      {(view) =>
        enabled.map((provider, index) => {
          if (view.kind === "ring" && index >= MAX_USAGE_RINGS) return null;
          const own: UsageView = view.kind === "ring" ? { kind: "ring", index } : view;
          return provider.driver === "claudeAgent" ? (
            <ClaudeReading key={provider.instanceId} provider={provider} view={own} />
          ) : (
            <ReadingView
              key={provider.instanceId}
              readings={providerReadings(provider)}
              view={own}
            />
          );
        })
      }
    </ProviderUsageButton>
  );
}
