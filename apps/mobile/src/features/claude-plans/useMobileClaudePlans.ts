import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { getClaudePlans, setClaudePlan } from "@t3tools/client-runtime/claude-plans";
import type {
  ClaudePlanRole,
  ExecutionEnvironmentDescriptor,
  ProviderInstanceId,
  SetClaudePlanInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Alert } from "react-native";
import { showPillNotice } from "../../components/PillNotice";
import { connectionAtomRuntime } from "../../connection/runtime";
import { isIPhone } from "../../lib/isIPhone";
import { useServerConfigs } from "../../state/entities";
import { showAccountSwitchToast } from "./accountSwitchToast";
import { findPlanTarget, MobilePlanSelection, planInput } from "./mobileClaudePlans";

const selections = Atom.family((_key: string) => Atom.make(() => new MobilePlanSelection()));
function ownerRequest<A, E>(
  ownerId: ExecutionEnvironmentDescriptor["environmentId"] | undefined,
  instanceId: ProviderInstanceId | undefined,
  request: (owner: ExecutionEnvironmentDescriptor) => Effect.Effect<A, E, EnvironmentRegistry>,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime);
      const target = findPlanTarget(appAtomRegistry.get(environmentServerConfigsAtom));
      if (!target?.owner || target.ownerId !== ownerId || target.instanceId !== instanceId) {
        throw new Error("Connect your phone to the Claude plan owner.");
      }
      return yield* request(target.owner.environment).pipe(Effect.provide(context));
    }),
  );
}

export function useMobileClaudePlans(refreshWaitingMachines = false) {
  const configs = useServerConfigs();
  const target = useMemo(() => (isIPhone ? findPlanTarget(configs) : null), [configs]);
  const selection = useAtomValue(selections(JSON.stringify([target?.ownerId, target?.instanceId])));
  const { state, pending, error } = useSyncExternalStore(
    selection.subscribe,
    selection.getSnapshot,
  );
  const ownerId = target?.ownerId;
  const hasOwner = !!target?.owner;
  const instanceId = target?.instanceId;
  const read = useCallback(async () => {
    if (!hasOwner || !instanceId) throw new Error("Connect your phone to the Claude plan owner.");
    return ownerRequest(ownerId, instanceId, (owner) => getClaudePlans(owner, instanceId));
  }, [hasOwner, ownerId, instanceId]);
  useFocusEffect(
    useCallback(() => {
      if (instanceId) void selection.refresh(read);
    }, [selection, read, instanceId]),
  );

  const waiting = state?.machines.some((machine) => machine.status === "waiting");
  useFocusEffect(
    useCallback(() => {
      if (!refreshWaitingMachines || !waiting || !hasOwner) return;
      const timer = setInterval(() => void selection.refresh(read), 15000);
      return () => clearInterval(timer);
    }, [refreshWaitingMachines, waiting, hasOwner, selection, read]),
  );

  const accounts = state?.accounts ?? target?.accounts ?? [];
  async function change(input: SetClaudePlanInput, undo = false, quiet = false) {
    try {
      const result = await selection.change(
        input,
        (value) => ownerRequest(ownerId, instanceId, (owner) => setClaudePlan(owner, value)),
        read,
      );
      if (!result || undo) return;
      if (quiet) {
        const label =
          result.state.accounts.find((a) => a.id === result.state[input.role].accountId)?.label ??
          "Default";
        showAccountSwitchToast({
          message: `Now using Claude ${label}`,
          undo: () => void change(result.undo, true),
        });
        return;
      }
      const current = result.state;
      const role = input.role;
      const label = (choice: ClaudePlanRole) =>
        current.accounts.find((a) => a.id === current[choice].accountId)?.label ?? "Default";
      showPillNotice(
        role === "projects" ? `Now using ${label(role)}` : `Assistant now uses ${label(role)}`,
        () => void change(result.undo, true),
      );
    } catch (failure) {
      Alert.alert(
        "Could not switch Claude plans",
        failure instanceof Error ? failure.message : String(failure),
      );
    }
  }
  /**
   * Switches the plan behind one role. `quiet` confirms with the Undo toast
   * instead of the alert that names every machine.
   */
  function choose(role: ClaudePlanRole, accountId: string, quiet = false) {
    if (pending) return;
    if (!state || !hasOwner) {
      Alert.alert(
        "Claude plans unavailable",
        error ||
          (hasOwner
            ? "Loading the current choices. Try again."
            : "Connect your phone to the Claude plan owner and try again."),
      );
      void selection.refresh(read);
    } else if (state[role].accountId !== accountId) {
      void change(planInput(state, role, accountId), false, quiet);
    }
  }
  return {
    accounts: target && accounts.length >= 2 ? accounts : [],
    state,
    pending,
    choose,
    error,
    machineLabel: (id: ExecutionEnvironmentDescriptor["environmentId"]) =>
      configs.get(id)?.environment.label ??
      target?.owner?.settings.agentPlacement.machines[id]?.label ??
      id,
  };
}
