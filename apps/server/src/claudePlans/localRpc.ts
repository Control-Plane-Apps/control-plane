import { join } from "node:path";

import {
  ClaudePlanError,
  type ClaudePlanState,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerSettings,
  type SetClaudePlanInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { claudeAccountIdentity, probeClaudeAccounts } from "./accounts.ts";
import { ClaudePlanChoiceStore } from "./choiceStore.ts";
import { configuredClaudePlanOwner } from "./owner.ts";

export const localClaudePlans = Effect.fn("localClaudePlans")(function* (
  stateDir: string,
  self: EnvironmentId,
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
  change?: SetClaudePlanInput,
) {
  const owner = yield* Effect.try(() => configuredClaudePlanOwner(self, Object.keys(settings.agentPlacement.machines).length));
  if (owner !== self) return yield* new ClaudePlanError({ message: "Connect to the configured Claude plan owner to change or view choices." });
  const accounts = yield* probeClaudeAccounts(settings, instanceId);
  return yield* Effect.try(() => {
    const store = new ClaudePlanChoiceStore(join(stateDir, "claude-plan-choices.sqlite"));
    try {
      let undo: SetClaudePlanInput | undefined;
      if (change) {
        const account = accounts.find((entry) => entry.id === change.accountId);
        if (change.accountId !== null && !account?.email) throw new Error("Sign in to the selected account first.");
        const { revision, previous } = store.set(owner, instanceId, change.role, change.expectedRevision, change.accountId, account?.email ? claudeAccountIdentity(account.email) : null);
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
        machines: [],
      };
      return { state, undo };
    } finally {
      store.close();
    }
  });
}, Effect.mapError((error) => error instanceof ClaudePlanError ? error : new ClaudePlanError({
  message: error.cause instanceof Error ? error.cause.message : "Could not read or save Claude plan choices.",
})));
