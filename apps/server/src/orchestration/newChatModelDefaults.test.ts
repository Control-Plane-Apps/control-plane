import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  type OrchestrationCommand,
  type ModelSelection,
  type ServerProviderModel,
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

const otherModel = "gpt-6-sol";
const cursorInstanceId = ProviderInstanceId.make("cursor-work");
const cursorModel = "composer";
const effortModel = (slug: string, optionId: string): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: optionId,
        label: "Reasoning",
        type: "select",
        options: [
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      },
    ],
  },
});
const provider = {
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
    effortModel(selection.model, "reasoningEffort"),
    effortModel(otherModel, "reasoningEffort"),
  ],
} as const;

const layer = Layer.merge(
  layerTest({
    modelReasoningEffortDefaults: {
      [instanceId]: { [selection.model]: "high", [otherModel]: "low" },
      [cursorInstanceId]: { [cursorModel]: "high" },
    },
  }),
  Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      provider,
      {
        ...provider,
        instanceId: cursorInstanceId,
        driver: ProviderDriverKind.make("cursor"),
        models: [effortModel(cursorModel, "reasoning")],
      },
      { ...provider, instanceId: ProviderInstanceId.make("another-codex") },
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

  it.effect(
    "looks up each exact model and instance and keeps the provider's effort option ID",
    () =>
      Effect.gen(function* () {
        const apply = yield* makeApplyNewChatModelDefaults;
        const selectionFor = (choice: ModelSelection) =>
          apply({ ...create, modelSelection: choice }).pipe(
            Effect.map((result) =>
              result.type === "thread.create" ? result.modelSelection : null,
            ),
          );
        const sol = { instanceId, model: otherModel };
        expect(yield* selectionFor(sol)).toEqual({
          ...sol,
          options: [{ id: "reasoningEffort", value: "low" }],
        });
        const cursor = { instanceId: cursorInstanceId, model: cursorModel };
        expect(yield* selectionFor(cursor)).toEqual({
          ...cursor,
          options: [{ id: "reasoning", value: "high" }],
        });
        const otherInstance = {
          ...selection,
          instanceId: ProviderInstanceId.make("another-codex"),
        };
        expect(yield* selectionFor(otherInstance)).toEqual(otherInstance);
      }).pipe(Effect.provide(layer)),
  );

  it("keeps every live adapter config stable when only a new-chat preference changes", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver, config: { binaryPath: "/local/codex" } } },
    };
    expect(
      deriveProviderInstanceConfigMap({
        ...settings,
        modelReasoningEffortDefaults: {
          [instanceId]: { [selection.model]: "high", [otherModel]: "low" },
        },
      }),
    ).toEqual(deriveProviderInstanceConfigMap(settings));
  });
});
