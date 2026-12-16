import type { ModelSelection, OrchestrationCommand } from "@t3tools/contracts";
import { applyModelReasoningEffortDefault } from "@t3tools/shared/model";
import { readModelReasoningEffort } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";

import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const makeApplyNewChatModelDefaults = Effect.gen(function* () {
  const registry = yield* ProviderRegistry;
  const settings = yield* ServerSettingsService;
  return Effect.fn("applyNewChatModelDefaults")(function* (command: OrchestrationCommand) {
    const create =
      command.type === "thread.create" && !command.handoffHold && !command.historyImport;
    const bootstrap = command.type === "thread.turn.start" ? command.bootstrap : undefined;
    if (!create && !bootstrap?.createThread) return command;

    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (!current) return command;
    const providers = yield* registry.getProviders;
    const apply = (selection: ModelSelection) =>
      applyModelReasoningEffortDefault(
        selection,
        providers.find((provider) => provider.instanceId === selection.instanceId),
        readModelReasoningEffort(current, selection.instanceId, selection.model),
      );

    if (create) return { ...command, modelSelection: apply(command.modelSelection) };
    if (command.type !== "thread.turn.start" || !bootstrap?.createThread) return command;
    return {
      ...command,
      ...(command.modelSelection ? { modelSelection: apply(command.modelSelection) } : {}),
      bootstrap: {
        ...bootstrap,
        createThread: {
          ...bootstrap.createThread,
          modelSelection: apply(bootstrap.createThread.modelSelection),
        },
      },
    };
  });
});
