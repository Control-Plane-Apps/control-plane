import { ClaudeAccountProbeCache } from "./accountProbeCache.ts";
import * as NodeCrypto from "node:crypto";
import { expandHomePath } from "../pathExpansion.ts";

import {
  type ClaudeAccount,
  ClaudeSettings,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { probeClaudeCapabilities } from "../provider/Layers/ClaudeProvider.ts";
import { claudeUsageResponseToLimits } from "../provider/Layers/claudeUsageLimits.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

export function claudeAccountIdentity(email: string) {
  return NodeCrypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export function claudeInstanceSettings(settings: ServerSettings, instanceId: ProviderInstanceId) {
  const instance = settings.providerInstances[instanceId];
  if (instance ? instance.driver !== "claudeAgent" : instanceId !== "claudeAgent") {
    throw new Error("Select a configured Claude provider instance.");
  }
  return {
    config: decodeClaudeSettings(
      instance ? (instance.config ?? {}) : settings.providers.claudeAgent,
    ),
    environment: mergeProviderInstanceEnvironment(instance?.environment),
  };
}

const probeCache = new ClaudeAccountProbeCache<ClaudeAccount>();
const encodeJsonKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const probeClaudeAccounts = Effect.fn("probeClaudeAccounts")(function* (
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
  stateDir: string,
  fresh = false,
) {
  const { config, environment } = yield* Effect.try(() =>
    claudeInstanceSettings(settings, instanceId),
  );
  return yield* Effect.forEach(config.accounts ?? [], (account) =>
    Effect.gen(function* () {
      const key = encodeJsonKey([stateDir, instanceId, account.id]);
      const fingerprint = NodeCrypto.createHash("sha256")
        .update(
          encodeJsonKey([
            config.binaryPath,
            account,
            settings.providerInstances[instanceId]?.environment,
            environment.CLAUDE_CONFIG_DIR,
          ]),
        )
        .digest("hex");
      const now = (yield* DateTime.now).epochMilliseconds;
      const cached = fresh ? undefined : probeCache.get(key, fingerprint, now);
      if (cached) return cached;
      const capabilities = yield* probeClaudeCapabilities(
        { ...config, binaryPath: expandHomePath(config.binaryPath), homePath: account.configDir },
        environment,
      );
      const email = capabilities?.email?.trim();
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const result: ClaudeAccount = {
        ...account,
        signInState: email
          ? ("signedIn" as const)
          : capabilities
            ? ("signedOut" as const)
            : ("unknown" as const),
        ...(email ? { email } : {}),
        ...(capabilities?.subscriptionType ? { plan: capabilities.subscriptionType } : {}),
        ...(capabilities?.usage
          ? {
              usageLimits: claudeUsageResponseToLimits({ response: capabilities.usage, checkedAt })
                .limits,
            }
          : {}),
      };
      probeCache.put(key, fingerprint, now, result);
      return result;
    }),
  );
});
