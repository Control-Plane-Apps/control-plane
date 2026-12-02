import { createHash } from "node:crypto";

import { ClaudeSettings, type ProviderInstanceId, type ServerSettings } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { probeClaudeCapabilities } from "../provider/Layers/ClaudeProvider.ts";
import { claudeUsageResponseToLimits } from "../provider/Layers/claudeUsageLimits.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";

export function claudeAccountIdentity(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export function claudeInstanceSettings(settings: ServerSettings, instanceId: ProviderInstanceId) {
  const instance = settings.providerInstances[instanceId];
  if (instance ? instance.driver !== "claudeAgent" : instanceId !== "claudeAgent") {
    throw new Error("Select a configured Claude provider instance.");
  }
  return {
    config: Schema.decodeUnknownSync(ClaudeSettings)(instance ? instance.config ?? {} : settings.providers.claudeAgent),
    environment: mergeProviderInstanceEnvironment(instance?.environment),
  };
}

export const probeClaudeAccounts = Effect.fn("probeClaudeAccounts")(function* (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
) {
  const { config, environment } = claudeInstanceSettings(settings, instanceId);
  return yield* Effect.forEach(config.accounts ?? [], (account) => Effect.gen(function* () {
    const capabilities = yield* probeClaudeCapabilities({ ...config, homePath: account.configDir }, environment);
    const email = capabilities?.email?.trim();
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return {
      ...account,
      signInState: email ? "signedIn" as const : capabilities ? "signedOut" as const : "unknown" as const,
      ...(email ? { email } : {}),
      ...(capabilities?.subscriptionType ? { plan: capabilities.subscriptionType } : {}),
      ...(capabilities?.usage ? {
        usageLimits: claudeUsageResponseToLimits({ response: capabilities.usage, checkedAt }).limits,
      } : {}),
    };
  }));
});
