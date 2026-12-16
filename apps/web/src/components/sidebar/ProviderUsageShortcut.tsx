import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useState } from "react";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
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
import { quotaWindows, selectedAccounts } from "../usage/providerQuota";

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
  const name =
    provider.driver === "codex"
      ? "ChatGPT / Codex"
      : (PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver);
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

function Track({
  driver,
  remaining,
}: {
  driver?: string | undefined;
  remaining?: number | undefined;
}) {
  const color =
    driver === "codex"
      ? "#4185de"
      : driver === "claudeAgent"
        ? "#d97757"
        : driver === "grok"
          ? "#8c74cc"
          : "var(--primary)";
  if (remaining === undefined)
    return (
      <span
        aria-hidden
        className="block h-1 w-full border-t-2 border-dashed border-muted-foreground"
      />
    );
  if (remaining === 0)
    return (
      <span
        aria-hidden
        className="block h-1 w-full rounded outline outline-offset-[-1px] outline-[#d93636]"
      />
    );
  return (
    <span
      aria-hidden
      className="block h-1 w-full overflow-hidden rounded bg-[#d5d5d1] dark:bg-[#525359]"
    >
      <span
        className="block h-full rounded"
        style={{ width: remaining + "%", backgroundColor: color }}
      />
    </span>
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
  return "Provider usage. " + (summary.join(". ") || "No providers enabled.");
}

export function UsageReading({
  readings,
  compact,
}: {
  readings: readonly Reading[];
  compact: boolean;
}) {
  if (compact) {
    const first = readings[0];
    const label = usageLabel(readings);
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="block min-h-0 w-full" />}>
          <span className="sr-only">{label}</span>
          <Track driver={first?.driver} remaining={first?.windows[0]?.remaining} />
        </TooltipTrigger>
        <TooltipPopup className="max-w-64">{label}</TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <>
      {readings.map(({ key, driver, title, role, identity, windows }) => (
        <section key={key + role} className="space-y-2 py-3 last:pb-0">
          <div className="flex items-center gap-2 [overflow-wrap:anywhere]">
            <ProviderInstanceIcon
              driverKind={driver}
              displayName={title}
              showBadge={false}
              iconClassName="size-4"
            />
            <strong className="font-medium">
              {title}
              {role && " · " + role}
            </strong>
            {identity && (
              <span className="ml-auto text-right text-muted-foreground">{identity}</span>
            )}
          </div>
          {!windows.length && <p className="text-xs text-muted-foreground">Usage unavailable</p>}
          {windows.map((window) => (
            <div key={window.id} className="space-y-1 text-xs">
              <div className="flex flex-wrap justify-between gap-x-2">
                <span className="min-w-0 [overflow-wrap:anywhere]">{window.label}</span>
                <span className="shrink-0">{window.remaining}% left</span>
              </div>
              <Track driver={driver} remaining={window.remaining} />
              {window.reset && (
                <div className="text-muted-foreground">
                  Resets{" "}
                  <time dateTime={window.reset}>
                    {new Date(window.reset).toLocaleString(undefined, {
                      weekday: "short",
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </time>
                </div>
              )}
            </div>
          ))}
        </section>
      ))}
    </>
  );
}

// The popover mounts a second subscriber on open. Its initial read refreshes
// this instance's shared plan store, including the always-mounted footer track.
function ClaudeReading({ provider, compact }: { provider: ServerProvider; compact: boolean }) {
  const plans = useClaudePlans(undefined, provider.instanceId);
  return <UsageReading readings={providerReadings(provider, plans)} compact={compact} />;
}

export function ProviderUsageButton({
  empty,
  children,
  onOpen,
  failed,
}: {
  empty: boolean;
  children: (compact: boolean) => React.ReactNode;
  onOpen?: () => void;
  failed?: boolean;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover
        onOpenChange={(open, details) => {
          if (open) {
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
              className="h-9 w-8 justify-center rounded-[7px] p-0"
              aria-label={empty ? usageLabel([]) : undefined}
            />
          }
        >
          <span className="flex h-8 w-[19px] flex-col justify-center gap-[3px]">
            {empty ? <Track /> : children(true)}
          </span>
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          alignOffset={-36}
          sideOffset={4}
          className="w-80 max-w-[calc(100vw-20px)] rounded-xl"
          viewportClassName="max-h-[min(var(--available-height),calc(100dvh-66px))] py-3.5 text-[13px] tabular-nums"
        >
          <PopoverTitle className="text-sm font-semibold">Provider usage</PopoverTitle>
          {failed && (
            <p role="status" className="mt-2 text-xs text-warning">
              Refresh failed. Readings may be out of date.
            </p>
          )}
          {empty && <p className="mt-3 text-xs text-muted-foreground">No providers enabled.</p>}
          <div className="divide-y divide-border/60">{children(false)}</div>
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
  return (
    <ProviderUsageButton empty={!enabled.length} failed={failed} onOpen={() => void onOpen()}>
      {(compact) =>
        enabled.map((provider) =>
          provider.driver === "claudeAgent" ? (
            <ClaudeReading key={provider.instanceId} provider={provider} compact={compact} />
          ) : (
            <UsageReading
              key={provider.instanceId}
              readings={providerReadings(provider)}
              compact={compact}
            />
          ),
        )
      }
    </ProviderUsageButton>
  );
}
