import { RegistryContext } from "@effect/atom-react";
import {
  selectFleetResourcesState,
  startFleetResourcesPolling,
} from "@t3tools/client-runtime/state/fleet-resources";
import type { FleetResourcesSnapshot } from "@t3tools/contracts";
import { watchCapacityClock } from "@t3tools/shared/fleetResources";
import { useContext, useEffect, useLayoutEffect, useState } from "react";
import { isElectron } from "~/env";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isMacPlatform } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { machinesView } from "./machines";
import { MachinesPopover } from "./MachinesPopover";

const scheduleTimeout = (run: () => void, delayMs: number) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

export function MachinesShortcut({
  environment,
  onSelect,
}: {
  environment: EnvironmentPresentation;
  onSelect: (id: string) => void;
}) {
  const registry = useContext(RegistryContext);
  const { environmentId } = environment;
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<FleetResourcesSnapshot | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const query = serverEnvironment.fleetResources({
      environmentId,
      input: open ? { fresh: true } : {},
    });
    let unsubscribe: (() => void) | undefined;
    const update = () => {
      const state = selectFleetResourcesState(registry.get(query));
      if (state.snapshot) setSnapshot(state.snapshot);
      setFailed(state.errorMessage !== null);
    };
    // Mounting the query performs its first read. Defer that too for hidden windows.
    const visibility = () => {
      const visible = document.visibilityState === "visible";
      if (!visible) {
        unsubscribe?.();
        unsubscribe = undefined;
      }
      if (visible && !unsubscribe)
        unsubscribe = registry.subscribe(query, update, { immediate: true });
      poller.setForeground(visible);
    };
    const poller = startFleetResourcesPolling({
      registry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentId,
      initialOpen: open,
      initialForeground: document.visibilityState === "visible",
    });
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      poller.stop();
      unsubscribe?.();
    };
  }, [registry, environmentId, open]);
  // Render from a clock snapshot. The layout effect refreshes it before paint for each new
  // snapshot, then again only when a displayed reading expires.
  const [now, setNow] = useState(0);
  useLayoutEffect(
    () => watchCapacityClock(snapshot, setNow, Date.now, scheduleTimeout),
    [snapshot],
  );
  const desktopLabel =
    isElectron &&
    (environment.entry.target._tag === "PrimaryConnectionTarget" ||
      isDesktopLocalConnectionTarget(environment.entry.target))
      ? isMacPlatform(navigator.platform)
        ? "This Mac"
        : "This PC"
      : null;
  const view = machinesView(
    snapshot,
    environment.label,
    environment.serverConfig?.settings.agentPlacement.machines ?? {},
    desktopLabel,
    failed || environment.connection.phase !== "connected",
    now,
  );
  return (
    <MachinesPopover
      {...view}
      open={open}
      onOpenChange={setOpen}
      onSelect={(id) => {
        setOpen(false);
        onSelect(id);
      }}
    />
  );
}
