import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageLimits } from "./providerUsageLimits.ts";

/**
 * Kept for older clients and peers. Every thread now uses one Claude account:
 * owners report it under both roles and accept a change sent for either.
 */
export const ClaudePlanRole = Schema.Literals(["assistant", "projects"]);
export type ClaudePlanRole = typeof ClaudePlanRole.Type;

export const ClaudeAccountConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  configDir: Schema.String,
});
export type ClaudeAccountConfig = typeof ClaudeAccountConfig.Type;

export const ClaudeAccountList = Schema.Array(ClaudeAccountConfig).check(
  Schema.makeFilter(
    (accounts) => new Set(accounts.map((account) => account.id)).size === accounts.length,
  ),
);

export const ClaudeAccount = Schema.Struct({
  ...ClaudeAccountConfig.fields,
  signInState: Schema.Literals(["signedIn", "signedOut", "unknown"]),
  email: Schema.optionalKey(TrimmedNonEmptyString),
  plan: Schema.optionalKey(TrimmedNonEmptyString),
  usageLimits: Schema.optionalKey(ServerProviderUsageLimits),
});
export type ClaudeAccount = typeof ClaudeAccount.Type;

export const ClaudePlanChoice = Schema.Struct({
  accountId: Schema.NullOr(TrimmedNonEmptyString),
  revision: NonNegativeInt,
});
export const ClaudePlanMachineStatus = Schema.Struct({
  environmentId: EnvironmentId,
  role: ClaudePlanRole,
  revision: NonNegativeInt,
  status: Schema.Literals(["switched", "waiting", "needsSignIn", "updateRequired"]),
  runningOnPreviousAccount: Schema.NullOr(NonNegativeInt),
});
export const ClaudePlanState = Schema.Struct({
  instanceId: ProviderInstanceId,
  ownerEnvironmentId: EnvironmentId,
  accounts: Schema.Array(ClaudeAccount),
  /** The global choice, mirrored under both legacy roles. */
  assistant: ClaudePlanChoice,
  projects: ClaudePlanChoice,
  machines: Schema.Array(ClaudePlanMachineStatus),
});
export type ClaudePlanState = typeof ClaudePlanState.Type;

export const SetClaudePlanInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  role: ClaudePlanRole,
  accountId: Schema.NullOr(TrimmedNonEmptyString),
  expectedRevision: NonNegativeInt,
});
export type SetClaudePlanInput = typeof SetClaudePlanInput.Type;

export const SetClaudePlanResult = Schema.Struct({
  state: ClaudePlanState,
  undo: SetClaudePlanInput,
});

export class ClaudePlanError extends Schema.TaggedError<ClaudePlanError>()("ClaudePlanError", {
  message: Schema.String,
}) {}
