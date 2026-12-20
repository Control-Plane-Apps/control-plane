import { RegistryContext } from "@effect/atom-react";
import {
  selectFleetResourcesState,
  startFleetResourcesPolling,
} from "@t3tools/client-runtime/state/fleet-resources";
import type { FleetResourcesSnapshot } from "@t3tools/contracts";
import { nextCapacityExpiry } from "@t3tools/shared/fleetResources";
import { useContext, useEffect, useState } from "react";
import { isElectron } from "~/env";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isMacPlatform } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { machinesView } from "./machines";
import { MachinesPopover } from "./MachinesPopover";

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
  const [, refreshExpiry] = useState(0);
  const expiry = nextCapacityExpiry(snapshot);
  useEffect(() => {
    if (expiry === null) return;
    const timer = setTimeout(
      () => refreshExpiry((value) => value + 1),
      Math.max(0, expiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiry]);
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
