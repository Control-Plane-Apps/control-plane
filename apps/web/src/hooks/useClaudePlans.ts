import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import {
  claudePlanSelectedAccountId,
  claudePlanSwitchInput,
  getClaudePlans,
  setClaudePlan,
} from "@t3tools/client-runtime/claude-plans";
import {
  createRuntimeCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ClaudeSettings,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ClaudePlanState,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type SetClaudePlanInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo } from "react";
import { createStore, useStore } from "zustand";

import { addSidebarNotice } from "../sidebarNotices";
import { toastManager } from "../components/ui/toast";
import { connectionAtomRuntime } from "../connection/runtime";
import { useServerConfigs } from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";

const defaultInstance = ProviderInstanceId.make("claudeAgent");
const readPlans = createRuntimeCommand(connectionAtomRuntime, {
  label: "Read Claude plans",
  execute: (input: {
    environment: ExecutionEnvironmentDescriptor;
    instanceId: ProviderInstanceId;
  }) => getClaudePlans(input.environment, input.instanceId),
});
const writePlan = createRuntimeCommand(connectionAtomRuntime, {
  label: "Change Claude plan",
  execute: (input: { environment: ExecutionEnvironmentDescriptor; change: SetClaudePlanInput }) =>
    setClaudePlan(input.environment, input.change),
});

interface PlanView {
  state?: ClaudePlanState | undefined;
  pending: boolean;
  error: string | null;
  read: symbol | null;
}

const planStore = Atom.family((_key: string) =>
  Atom.make(() => createStore<PlanView>(() => ({ pending: false, error: null, read: null }))),
);

function errorMessage(result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) {
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? cause.message : "Could not reach the Claude plan owner.";
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

/** The one account every thread uses. The owner mirrors it under both legacy roles. */
function selectedAccountId(state: ClaudePlanState | undefined, defaultFolder: string | undefined) {
  if (!state) return null;
  const selected = claudePlanSelectedAccountId(state);
  if (selected !== null)
    return state.accounts.some((account) => account.id === selected) ? selected : null;
  const matches = state.accounts.filter((account) => account.configDir.trim() === defaultFolder);
  return matches.length === 1 ? matches[0]!.id : null;
}

export function useClaudePlans(
  environmentId?: EnvironmentId | null,
  instanceId = defaultInstance,
  surface: "usage" | "settings" = "usage",
) {
  const navigate = useNavigate();
  const primaryId = usePrimaryEnvironmentId();
  const configs = useServerConfigs();
  const id = environmentId === undefined ? primaryId : environmentId;
  const config = id ? configs.get(id) : undefined;
  const descriptor = config?.environment;
  const ownerId = config?.settings.claudePlanOwnerEnvironmentId ?? id;
  const environment = useMemo(
    () =>
      descriptor && ownerId ? { ...descriptor, claudePlanOwnerEnvironmentId: ownerId } : undefined,
    [descriptor, ownerId],
  );
  const settings = ownerId ? configs.get(ownerId)?.settings : undefined;
  const instance = settings?.providerInstances[instanceId];
  const defaultFolder = useMemo(() => {
    if (!settings) return undefined;
    if (!instance)
      return instanceId === defaultInstance ? settings.providers.claudeAgent.homePath : undefined;
    return Option.getOrUndefined(decodeClaudeSettings(instance.config ?? {}))?.homePath;
  }, [settings, instance, instanceId]);
  const owner = useEnvironment(ownerId ?? null);
  const localInstance = config?.settings.providerInstances[instanceId];
  const enabled = localInstance
    ? resolveProviderInstanceEnabled(localInstance)
    : instanceId === defaultInstance && config?.settings.providers.claudeAgent.enabled !== false;
  const supported =
    (enabled || surface === "settings") &&
    environment?.capabilities.claudePlanSelection === true &&
    (!owner?.serverConfig ||
      owner.serverConfig.environment.capabilities.claudePlanSelection === true);
  const offline = owner?.connection.phase !== "connected";
  const store = useAtomValue(planStore(JSON.stringify([ownerId, instanceId])));
  const view = useStore(store);
  const read = useAtomCommand(readPlans, { reportFailure: false });
  const write = useAtomCommand(writePlan, { reportFailure: false });

  const refresh = useCallback(async () => {
    if (!environment || !supported || offline || store.getState().pending || store.getState().read)
      return;
    const token = Symbol();
    store.setState({ read: token });
    const result = await read({ environment, instanceId });
    if (store.getState().read !== token) return;
    store.setState(
      result._tag === "Success"
        ? { state: result.value, error: null, read: null }
        : { error: errorMessage(result), read: null },
    );
  }, [environment, supported, offline, store, read, instanceId]);

  useEffect(() => {
    if (!supported || offline) return;
    void refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [supported, offline, refresh]);

  const waiting = view.state?.machines.some((machine) => machine.status === "waiting");
  useEffect(() => {
    if (!waiting || !supported || offline) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [waiting, supported, offline, refresh]);

  async function change(inputs: SetClaudePlanInput[], undoing = false) {
    if (!supported || !environment || !inputs.length || store.getState().pending) return;
    if (offline) {
      toastManager.add({ type: "error", title: "The Claude plan owner is offline." });
      return;
    }
    store.setState({ pending: true, read: null });
    const rollback: SetClaudePlanInput[] = [];
    let state = store.getState().state;
    for (const [index, input] of inputs.entries()) {
      // An owner on an older version keeps the roles apart; current owners
      // switch both with the first request, so the follow-up is skipped.
      if (index > 0 && state?.[input.role].accountId === input.accountId) continue;
      const pending =
        index > 0 && state ? { ...input, expectedRevision: state[input.role].revision } : input;
      const result = await write({ environment, change: pending });
      if (result._tag === "Failure") {
        // An older owner accepts one role per request. Its revision-checked
        // undo cannot overwrite a concurrent choice made on another device.
        let rollbackError: string | null = null;
        for (const reverse of rollback) {
          const restored = await write({ environment, change: reverse });
          if (restored._tag === "Failure") rollbackError = errorMessage(restored);
        }
        const latest = await read({ environment, instanceId });
        const title = [
          errorMessage(result),
          rollbackError && "Could not restore the previous account. " + rollbackError,
          latest._tag === "Success"
            ? "Check the Claude account and try again."
            : "Account selection unknown. Refresh to verify. " + errorMessage(latest),
        ]
          .filter(Boolean)
          .join(" ");
        store.setState({
          state: latest._tag === "Success" ? latest.value : undefined,
          pending: false,
          error: title,
        });
        toastManager.add({ type: "error", title });
        return;
      }
      state = result.value.state;
      rollback.unshift(result.value.undo);
    }
    store.setState({ state, pending: false, error: null });
    if (!state || undoing) return;
    const label = state.accounts.find((account) => account.id === inputs[0]?.accountId)?.label;
    const aligned = (["assistant", "projects"] as const).every(
      (role) => state?.[role].accountId === inputs[0]?.accountId,
    );
    const title = aligned ? "Now using " + label : "Claude accounts changed on another device";
    const description = state.machines.some((machine) => machine.status !== "switched")
      ? "Some machines are still waiting or need attention."
      : "Running turns may finish on the previous account.";
    addSidebarNotice({
      id: "claude-plan-selection",
      kind: aligned ? "info" : "needs-you",
      title,
      // A clean switch reads as one line with Undo; a split one says what is still pending.
      ...(aligned ? {} : { body: description }),
      onOpen: () => {
        void navigate({
          to: "/settings/providers",
          search: { environmentId: environment.environmentId, instanceId },
        });
      },
      onUndo: () => {
        void change(rollback, true);
      },
    });
  }

  function select(accountId: string) {
    const current = view.state;
    if (!current || !current.accounts.some((account) => account.id === accountId)) return;
    const first = claudePlanSwitchInput(current, accountId);
    if (!first) return;
    // Projects first: it is the global choice. The Assistant write is skipped
    // unless the owner's reply shows an older owner that kept it separate.
    return change([
      first,
      { ...first, role: "assistant", expectedRevision: current.assistant.revision },
    ]);
  }

  return {
    supported,
    selectedAccountId: selectedAccountId(supported ? view.state : undefined, defaultFolder),
    state: supported ? view.state : undefined,
    pending: view.pending,
    error: !supported ? null : offline ? "The Claude plan owner is offline." : view.error,
    refresh,
    select,
  };
}
