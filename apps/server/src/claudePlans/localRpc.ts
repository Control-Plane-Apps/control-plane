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
        let undo: SetClaudePlanInput | undefined;
        if (change) {
          const account = accounts.find((entry) => entry.id === change.accountId);
          if (change.accountId !== null && !account?.email)
            throw new Error("Sign in to the selected account first.");
          const { revision, previous } = store.set(
            owner,
            instanceId,
            change.role,
            change.expectedRevision,
            change.accountId,
            account?.email ? claudeAccountIdentity(account.email) : null,
          );
          undo = { ...change, expectedRevision: revision, accountId: previous.accountId };
        }
        const read = (role: "assistant" | "projects") => {
          const { revision, accountId } = store.get(owner, instanceId, role);
          return { revision, accountId };
        };
        const state: ClaudePlanState = {
          instanceId,
          ownerEnvironmentId: owner,
          accounts,
          assistant: read("assistant"),
          projects: read("projects"),
          machines: [
            self,
            ...Object.keys(settings.agentPlacement.machines)
              .filter((id) => id !== self)
              .map((id) => EnvironmentId.make(id)),
          ].flatMap((environmentId) =>
            (["assistant", "projects"] as const).map((role) => {
              const { revision } = read(role);
              return {
                environmentId,
                role,
                revision,
                status:
                  environmentId === self || revision === 0
                    ? "switched"
                    : store.receipt(owner, environmentId, instanceId, role, revision),
                runningOnPreviousAccount: store.running(
                  owner,
                  environmentId,
                  instanceId,
                  role,
                  revision,
                ),
              };
            }),
          ),
        };
        return { state, undo };
      } finally {
        store.close();
      }
    });
    const machines = yield* Effect.forEach(result.state.machines, (machine) =>
      machine.environmentId === self
        ? runningOnPreviousAccount(
            instanceId,
            machine.role,
            result.state[machine.role].accountId,
          ).pipe(Effect.map((count) => ({ ...machine, runningOnPreviousAccount: count })))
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
