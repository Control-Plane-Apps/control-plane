import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  type OrchestrationCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { layerTest } from "../serverSettings.ts";
import { makeApplyNewChatModelDefaults } from "./newChatModelDefaults.ts";

const instanceId = ProviderInstanceId.make("work");
const driver = ProviderDriverKind.make("codex");
const selection = { instanceId, model: "gpt-6.2-astra" };
const createdAt = "2026-12-03T12:00:00.000Z";
const create = {
  type: "thread.create",
  commandId: CommandId.make("create"),
  threadId: ThreadId.make("thread"),
  projectId: ProjectId.make("project"),
  title: "New thread",
  modelSelection: selection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdAt,
} as const satisfies OrchestrationCommand;

const turn = {
  type: "thread.turn.start",
  commandId: CommandId.make("start"),
  threadId: create.threadId,
  message: {
    messageId: MessageId.make("message"),
    role: "user",
    text: "Hi",
    attachments: [],
  },
  runtimeMode: create.runtimeMode,
  interactionMode: create.interactionMode,
  modelSelection: selection,
  createdAt,
} as const satisfies OrchestrationCommand;

const layer = Layer.merge(
  layerTest({
    providerInstances: { [instanceId]: { driver, config: { astraReasoningEffort: "high" } } },
  }),
  Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: createdAt,
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: selection.model,
            name: "Astra",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "high", label: "High" },
                    { id: "low", label: "Low" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ]),
  }),
);

describe("new chat model defaults", () => {
  it.effect("stores the instance default on creation and sends it on a bootstrap first turn", () =>
    Effect.gen(function* () {
      const apply = yield* makeApplyNewChatModelDefaults;
      const expected = { ...selection, options: [{ id: "reasoningEffort", value: "high" }] };
      expect(yield* apply(create)).toMatchObject({ modelSelection: expected });
      expect(yield* apply({ ...turn, bootstrap: { createThread: create } })).toMatchObject({
        modelSelection: expected,
        bootstrap: { createThread: { modelSelection: expected } },
      });
      const explicit = { ...selection, options: [{ id: "reasoningEffort", value: "low" }] };
      expect(
        yield* apply({
          ...turn,
          modelSelection: explicit,
          bootstrap: { createThread: { ...create, modelSelection: explicit } },
        }),
      ).toMatchObject({
        modelSelection: explicit,
        bootstrap: { createThread: { modelSelection: explicit } },
      });
      expect(yield* apply(turn)).toBe(turn);
      const imported = { ...create, historyImport: true } as const;
      expect(yield* apply(imported)).toBe(imported);
    }).pipe(Effect.provide(layer)),
  );

  it("keeps the live adapter config stable when only a new-chat preference changes", () => {
    const configMap = (effort: string) =>
      deriveProviderInstanceConfigMap({
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          codex: { ...DEFAULT_SERVER_SETTINGS.providers.codex, astraReasoningEffort: effort },
        },
        providerInstances: {
          [instanceId]: {
            driver,
            config: { binaryPath: "/local/codex", astraReasoningEffort: effort },
          },
        },
      });
    expect(configMap("high")).toEqual(configMap("low"));
    expect(configMap("high")[instanceId]?.config).toEqual({ binaryPath: "/local/codex" });
  });
});
