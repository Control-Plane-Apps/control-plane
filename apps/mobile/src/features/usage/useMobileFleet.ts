import { useAtomValue } from "@effect/atom-react";
import {
  selectFleetResourcesState,
  startFleetResourcesPolling,
  type FleetResourcesPoller,
} from "@cp/client-runtime/state/fleet-resources";
import { fleetMachineRows, watchCapacityClock } from "@cp/shared/fleetResources";
import { Atom } from "effect/unstable/reactivity";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { fleetAttention, fleetDisplay, machineRow, type PreviousFleet } from "./machineRows";

const scheduleTimeout = (run: () => void, delayMs: number) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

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
  const current = state?.snapshot ?? null;
  const [previous, setPrevious] = useState<PreviousFleet | null>(null);
  if (environmentId && current && !state?.errorMessage) {
    if (previous?.environmentId !== environmentId || previous.snapshot !== current) {
      setPrevious({ environmentId, snapshot: current });
    }
  } else if (previous && previous.environmentId !== environmentId) {
    setPrevious(null);
  }
  const { snapshot, notice } = fleetDisplay(
    environmentId,
    current,
    host?.connection.phase !== "connected" || !!state?.errorMessage,
    previous,
  );
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const retry = () => {
    if (enabled) void poller.current?.refreshNow();
    else if (environmentId) void retryEnvironment(environmentId);
  };
  // Render from a clock snapshot. The layout effect refreshes it before paint for each new
  // snapshot, then again only when a displayed reading expires.
  const [now, setNow] = useState(0);
  useLayoutEffect(
    () => watchCapacityClock(snapshot, setNow, Date.now, scheduleTimeout),
    [snapshot],
  );
  const rows =
    host && (!notice || snapshot)
      ? fleetMachineRows(
          snapshot,
          config?.environment.label ?? host.entry.target.label,
          config?.settings.agentPlacement.machines ?? {},
        ).map((machine) => machineRow(machine, !!notice, now))
      : [];
  return {
    rows,
    notice,
    retry: environmentId ? retry : null,
    attention: !notice && fleetAttention(snapshot, now),
  };
}
