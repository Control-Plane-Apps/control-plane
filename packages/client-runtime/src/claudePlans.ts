import {
  ClaudePlanError,
  WS_METHODS,
  type ExecutionEnvironmentDescriptor,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentRegistry } from "./connection/registry.ts";
import { EnvironmentSupervisor } from "./connection/supervisor.ts";
import type { ClaudePlanState, SetClaudePlanInput } from "@t3tools/contracts";

/** The one Claude account every thread uses. Owners mirror it under both legacy roles. */
export function claudePlanSelectedAccountId(state: ClaudePlanState): string | null {
  return state.projects.accountId;
}

/** Whether the plan owner keeps one account for all threads (see `claudePlanGlobalChoice`). */
export function claudePlanIsGlobal(owner: Pick<ExecutionEnvironmentDescriptor, "capabilities">) {
  return owner.capabilities.claudePlanGlobalChoice === true;
}

/**
 * The first write of a global switch, or null when every thread already uses
 * the account. It names the Projects role so an older owner applies it to
 * Projects; a current owner applies it to every thread.
 */
export function claudePlanSwitchInput(
  state: ClaudePlanState,
  accountId: string,
): SetClaudePlanInput | null {
  if (state.projects.accountId === accountId && state.assistant.accountId === accountId)
    return null;
  return {
    instanceId: state.instanceId,
    role: "projects",
    accountId,
    expectedRevision: state.projects.revision,
  };
}

/**
 * After `claudePlanSwitchInput` succeeds, the Assistant write an older owner
 * still needs, read from the state it returned. Null on a current owner,
 * whose returned state already carries the account under both roles.
 */
export function claudePlanFollowUpInput(
  state: ClaudePlanState,
  accountId: string,
): SetClaudePlanInput | null {
  if (state.assistant.accountId === accountId) return null;
  return {
    instanceId: state.instanceId,
    role: "assistant",
    accountId,
    expectedRevision: state.assistant.revision,
  };
}

/**
 * Display the selection while its compare-and-set is pending. Peer receipts
 * stay authoritative. A global owner moves both roles at once.
 */
export function optimisticClaudePlan(
  state: ClaudePlanState,
  input: SetClaudePlanInput,
  global = false,
): ClaudePlanState {
  if (
    input.instanceId !== state.instanceId ||
    input.expectedRevision !== state[input.role].revision
  ) {
    return state;
  }
  const next = { accountId: input.accountId, revision: input.expectedRevision + 1 };
  return global ? { ...state, assistant: next, projects: next } : { ...state, [input.role]: next };
}

const ownerClient = Effect.fn("claudePlans.ownerClient")(function* (
  environment: ExecutionEnvironmentDescriptor,
) {
  const owner = environment.claudePlanOwnerEnvironmentId ?? environment.environmentId;
  const registry = yield* EnvironmentRegistry;
  const session = yield* registry
    .run(
      owner,
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor;
        return yield* SubscriptionRef.get(supervisor.session);
      }),
    )
    .pipe(
      Effect.mapError(
        () =>
          new ClaudePlanError({ message: "Connect this client to the Claude plan owner first." }),
      ),
    );
  if (Option.isNone(session))
    return yield* new ClaudePlanError({ message: "The Claude plan owner is offline." });
  return session.value.client;
});

export const getClaudePlans = Effect.fn("claudePlans.get")(function* (
  environment: ExecutionEnvironmentDescriptor,
  instanceId: ProviderInstanceId,
) {
  const client = yield* ownerClient(environment);
  return yield* client[WS_METHODS.serverGetClaudePlans]({ instanceId });
});

export const setClaudePlan = Effect.fn("claudePlans.set")(function* (
  environment: ExecutionEnvironmentDescriptor,
  input: SetClaudePlanInput,
) {
  const client = yield* ownerClient(environment);
  return yield* client[WS_METHODS.serverSetClaudePlan](input);
});

export function claudePlanUsageText(account: ClaudePlanState["accounts"][number]): string | null {
  const limits = account.usageLimits;
  if (!limits?.windows.length || limits.unavailable) return null;
  const usedPercent = Math.max(...limits.windows.map((window) => window.usedPercent));
  return `${Math.round(100 - usedPercent)}% left`;
}

export function claudePlanStatusText(
  status: ClaudePlanState["machines"][number]["status"],
): string {
  switch (status) {
    case "switched":
      return "Switched";
    case "waiting":
      return "Waiting";
    case "needsSignIn":
      return "Needs sign-in";
    case "updateRequired":
      return "Update required";
  }
}
