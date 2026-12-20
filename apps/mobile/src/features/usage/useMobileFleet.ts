import { useAtomValue } from "@effect/atom-react";
import {
  selectFleetResourcesState,
  startFleetResourcesPolling,
  type FleetResourcesPoller,
} from "@t3tools/client-runtime/state/fleet-resources";
import {
  fleetMachineRows,
  hasFleetAttention,
  nextCapacityExpiry,
} from "@t3tools/shared/fleetResources";
import { Atom } from "effect/unstable/reactivity";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { machineRow } from "./machineRows";

const paused = Atom.make(null);

export function useMobileFleet(open: boolean) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const entries = Array.from(presentations);
  const target = entries.find(([, p]) => p.connection.phase === "connected") ?? entries[0];
  const environmentId = target?.[0];
  const host = target?.[1];
  const config = host?.serverConfig;
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  // Unmount the query too, so a reconnect while backgrounded cannot trigger a read.
  const enabled = active && host?.connection.phase === "connected";
  const result = useAtomValue(
    enabled && environmentId
      ? serverEnvironment.fleetResources({ environmentId, input: open ? { fresh: true } : {} })
      : paused,
  );
  const poller = useRef<FleetResourcesPoller | null>(null);
  const isOpen = useEffectEvent(() => open);
  useEffect(() => {
    if (!enabled || !environmentId) return;
    const polling = startFleetResourcesPolling({
      registry: appAtomRegistry,
      server: serverEnvironment,
      presentations: environmentPresentations,
      environmentId,
      initialOpen: isOpen(),
    });
    poller.current = polling;
    return () => {
      polling.stop();
      poller.current = null;
    };
  }, [enabled, environmentId, poller]);
  useEffect(() => {
    poller.current?.setOpen(open);
  }, [open, poller]);
  const state = result && selectFleetResourcesState(result);
  const snapshot = state?.snapshot ?? null;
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
  const rows = host
    ? fleetMachineRows(
        snapshot,
        config?.environment.label ?? host.entry.target.label,
        config?.settings.agentPlacement.machines ?? {},
      ).map((machine) =>
        machineRow(
          machine,
          !snapshot && (host.connection.phase !== "connected" || !!state?.errorMessage),
          !!state?.errorMessage,
        ),
      )
    : [];
  return { rows, attention: !state?.errorMessage && hasFleetAttention(snapshot) };
}
