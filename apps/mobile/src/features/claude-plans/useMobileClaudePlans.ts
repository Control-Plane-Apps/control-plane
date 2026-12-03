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
import { connectionAtomRuntime } from "../../connection/runtime";
import { isIPhone } from "../../lib/isIPhone";
import { useServerConfigs } from "../../state/entities";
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
  async function change(input: SetClaudePlanInput, undo = false) {
    try {
      const result = await selection.change(
        input,
        (value) => ownerRequest(ownerId, instanceId, (owner) => setClaudePlan(owner, value)),
        read,
      );
      if (!result || undo) return;
      const current = result.state;
      const role = input.role;
      const other = role === "projects" ? "assistant" : "projects";
      const label = (choice: ClaudePlanRole) =>
        current.accounts.find((a) => a.id === current[choice].accountId)?.label ?? "Default";
      const machines = current.machines.filter((m) => m.role === role);
      const switched = machines.filter((m) => m.status === "switched").length;
      Alert.alert(
        role === "projects"
          ? `Projects now use ${label(role)}`
          : `Assistant now uses ${label(role)}`,
        `${other === "assistant" ? "Assistant stays" : "Projects stay"} on ${label(other)}. ${switched} of ${machines.length} ${machines.length === 1 ? "machine" : "machines"} switched.`,
        [{ text: "Undo", onPress: () => void change(result.undo, true) }, { text: "Done" }],
      );
    } catch (failure) {
      Alert.alert(
        "Could not switch Claude plans",
        failure instanceof Error ? failure.message : String(failure),
      );
    }
  }
  function choose(role: ClaudePlanRole, accountId: string) {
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
      void change(planInput(state, role, accountId));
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
