import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { getClaudePlans, setClaudePlan } from "@t3tools/client-runtime/claude-plans";
import type {
  ClaudePlanState,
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
import {
  activePlanAccountId,
  findPlanTarget,
  isPlanSplit,
  MobilePlanSelection,
  rolesToSwitch,
} from "./mobileClaudePlans";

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
  const write = (value: SetClaudePlanInput) =>
    ownerRequest(ownerId, instanceId, (owner) => setClaudePlan(owner, value));
  const labelOf = (current: ClaudePlanState) =>
    current.accounts.find((a) => a.id === activePlanAccountId(current))?.label ?? "Default";

  async function undo(inputs: readonly SetClaudePlanInput[]) {
    try {
      await selection.undo(inputs, write, read);
    } catch (failure) {
      Alert.alert(
        "Could not undo the Claude switch",
        failure instanceof Error ? failure.message : String(failure),
      );
    }
  }

  /**
   * Switches the one Claude account the Assistant and Projects run on. An
   * older owner that still keeps a choice per role gets both roles moved, so
   * picking the account Projects already use finishes a split.
   */
  function choose(accountId: string) {
    if (pending) return;
    if (!state || !hasOwner) {
      Alert.alert(
        "Claude account unavailable",
        error ||
          (hasOwner
            ? "Loading the current account. Try again."
            : "Connect your phone to the Claude plan owner and try again."),
      );
      void selection.refresh(read);
      return;
    }
    void switchTo(state, accountId);
  }

  async function switchTo(current: ClaudePlanState, accountId: string) {
    try {
      const result = await selection.change(
        accountId,
        rolesToSwitch(current, accountId),
        write,
        read,
      );
      if (!result) return;
      showPillNotice(`Now using Claude ${labelOf(result.state)}`, () => void undo(result.undo));
    } catch (failure) {
      Alert.alert(
        "Could not switch Claude account",
        failure instanceof Error ? failure.message : String(failure),
      );
    }
  }
  return {
    accounts: target && accounts.length >= 2 ? accounts : [],
    state,
    /** The account the Assistant and Projects run on, or null before the first read. */
    activeAccountId: state ? activePlanAccountId(state) : null,
    /** An older owner whose Assistant still runs on another account. */
    split: !!state && isPlanSplit(state),
    pending,
    choose,
    error,
    machineLabel: (id: ExecutionEnvironmentDescriptor["environmentId"]) =>
      configs.get(id)?.environment.label ??
      target?.owner?.settings.agentPlacement.machines[id]?.label ??
      id,
  };
}
