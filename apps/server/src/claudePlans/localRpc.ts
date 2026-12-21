import { runningOnPreviousAccount } from "./running.ts";

import {
  ClaudePlanError,
  type ClaudePlanState,
  EnvironmentId,
  type ProviderInstanceId,
  type ServerSettings,
  type SetClaudePlanInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { claudeAccountIdentity, probeClaudeAccounts } from "./accounts.ts";
import { ClaudePlanChoiceStore } from "./choiceStore.ts";

const isClaudePlanError = Schema.is(ClaudePlanError);

const statusRank = { updateRequired: 3, needsSignIn: 2, waiting: 1, switched: 0 } as const;

/**
 * A peer receives the global choice once per legacy role, because older peers
 * route Assistant and Project threads separately. It has switched only when
 * both deliveries landed; otherwise it reports the one that needs attention.
 */
function peerStatus(
  store: ClaudePlanChoiceStore,
  owner: string,
  machine: string,
  instanceId: ProviderInstanceId,
  revision: number,
) {
  const roles = (["projects", "assistant"] as const).map((role) => ({
    status: store.receipt(owner, machine, instanceId, role, revision),
    running: store.running(owner, machine, instanceId, role, revision),
  }));
  const status = roles.reduce((worst, entry) =>
    statusRank[entry.status] > statusRank[worst.status] ? entry : worst,
  ).status;
  // Current peers count every running thread in each receipt, so take the larger.
  const counts = roles.flatMap((entry) => (entry.running === null ? [] : [entry.running]));
  return { status, runningOnPreviousAccount: counts.length ? Math.max(...counts) : null };
}

export const localClaudePlans = Effect.fn("localClaudePlans")(
  function* (
    stateDir: string,
    self: EnvironmentId,
    settings: ServerSettings,
    instanceId: ProviderInstanceId,
    change?: SetClaudePlanInput,
  ) {
    const owner = settings.claudePlanOwnerEnvironmentId ?? self;
    if (owner !== self)
      return yield* new ClaudePlanError({
        message: "Connect to the configured Claude plan owner to change or view choices.",
      });
    const accounts = yield* probeClaudeAccounts(settings, instanceId, stateDir, Boolean(change));
    const storePath = (yield* Path.Path).join(stateDir, "claude-plan-choices.sqlite");
    const result = yield* Effect.try(() => {
      const store = new ClaudePlanChoiceStore(storePath);
      try {
        store.converge(owner);
        let undo: SetClaudePlanInput | undefined;
        if (change) {
          const account = accounts.find((entry) => entry.id === change.accountId);
          if (change.accountId !== null && !account?.email)
            throw new Error("Sign in to the selected account first.");
          // A role from an older client is accepted and switches every thread.
          const { revision, previous } = store.set(
            owner,
            instanceId,
            change.expectedRevision,
            change.accountId,
            account?.email ? claudeAccountIdentity(account.email) : null,
          );
          undo = { ...change, expectedRevision: revision, accountId: previous.accountId };
        }
        const { revision, accountId } = store.get(owner, instanceId);
        const choice = { revision, accountId };
        const state: ClaudePlanState = {
          instanceId,
          ownerEnvironmentId: owner,
          accounts,
          // Older clients read two roles; both carry the one global choice.
          assistant: choice,
          projects: choice,
          machines: [
            self,
            ...Object.keys(settings.agentPlacement.machines)
              .filter((id) => id !== self)
              .map((id) => EnvironmentId.make(id)),
          ].map((environmentId) => ({
            environmentId,
            role: "projects" as const,
            revision,
            ...(environmentId === self || revision === 0
              ? { status: "switched" as const, runningOnPreviousAccount: null }
              : peerStatus(store, owner, environmentId, instanceId, revision)),
          })),
        };
        return { state, undo };
      } finally {
        store.close();
      }
    });
    const machines = yield* Effect.forEach(result.state.machines, (machine) =>
      machine.environmentId === self
        ? runningOnPreviousAccount(instanceId, result.state.projects.accountId).pipe(
            Effect.map((count) => ({ ...machine, runningOnPreviousAccount: count })),
          )
        : Effect.succeed(machine),
    );
    return { ...result, state: { ...result.state, machines } };
  },
  Effect.mapError((error) =>
    isClaudePlanError(error)
      ? error
      : new ClaudePlanError({
          message:
            error.cause instanceof Error
              ? error.cause.message
              : "Could not read or save Claude plan choices.",
        }),
  ),
);
