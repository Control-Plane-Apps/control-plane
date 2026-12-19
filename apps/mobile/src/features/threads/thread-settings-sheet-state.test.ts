import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId, type ProviderOptionSelection } from "@t3tools/contracts";

import type { ModelOption } from "../../lib/modelOptions";
import {
  canCommitPendingModel,
  favoritesFirst,
  modelFavoriteKey,
  modelMatchesCatalogQuery,
  displayModelLabel,
  effortStopIndex,
  nearestEffortStop,
  phoneModelCatalog,
  toggleModelFavorite,
} from "./thread-settings-sheet-state";

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: null,
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

describe("thread settings sheet state", () => {
  it("keeps favorites in catalog order ahead of other models", () => {
    const models = [
      modelOption("first"),
      modelOption("second"),
      modelOption("third"),
      modelOption("fourth"),
    ];
    const favorites = new Set([models[2]!.key, models[0]!.key]);

    expect(favoritesFirst(models, favorites).map((model) => model.selection.model)).toEqual([
      "first",
      "third",
      "second",
      "fourth",
    ]);
    expect(models.map((model) => model.selection.model)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ]);
  });

  it("adds and removes favorites for one provider instance", () => {
    const codexModel = modelOption("shared");
    const otherProvider = ProviderInstanceId.make("codex_personal");
    const personalModel = {
      ...codexModel,
      key: modelFavoriteKey(otherProvider, "shared"),
      selection: { ...codexModel.selection, instanceId: otherProvider },
    };
    const favorites = toggleModelFavorite([], codexModel);

    expect(toggleModelFavorite(favorites, personalModel)).toEqual([
      { provider: ProviderInstanceId.make("codex"), model: "shared" },
      { provider: otherProvider, model: "shared" },
    ]);
    expect(toggleModelFavorite(favorites, codexModel)).toEqual([]);
  });

  it("matches visible model and provider terms", () => {
    const model = modelOption("gpt-next");

    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "NEXT" })).toBe(true);
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "codex" })).toBe(true);
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Codex", query: "claude" })).toBe(
      false,
    );
  });

  it("treats whitespace-only catalog searches as empty", () => {
    expect(
      modelMatchesCatalogQuery({
        model: modelOption("gpt-next"),
        providerLabel: "Codex",
        query: "   ",
      }),
    ).toBe(true);
  });

  it("matches the upstream provider's display name", () => {
    const model = {
      ...modelOption("opencode/claude-fable-5"),
      label: "Claude Fable 5",
      subtitle: "OpenCode Zen",
    };

    expect(modelMatchesCatalogQuery({ model, providerLabel: "OpenCode", query: " ZEN " })).toBe(
      true,
    );
    expect(modelMatchesCatalogQuery({ model, providerLabel: "OpenCode", query: "copilot" })).toBe(
      false,
    );
  });

  it("cannot save a staged model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });
});

function driverModel(driver: string, model: string, patch: Partial<ModelOption> = {}): ModelOption {
  return {
    ...modelOption(model),
    key: `${driver}:${model}`,
    providerKey: driver,
    providerLabel: driver,
    providerDriver: driver,
    ...patch,
  };
}

describe("phone model catalog", () => {
  const claude = {
    providerKey: "claudeAgent",
    providerLabel: "Claude",
    models: [
      driverModel("claudeAgent", "opus", { label: "Claude Opus 5.5" }),
      driverModel("claudeAgent", "old", { label: "Claude Old", isLegacy: true }),
    ],
  };
  const router = {
    providerKey: "openrouter",
    providerLabel: "OpenRouter",
    models: [
      driverModel("opencode", "a", { label: "Opus 5.5" }),
      driverModel("opencode", "b", { label: "Llama" }),
    ],
  };
  const labels = (rows: ReturnType<typeof phoneModelCatalog>) => rows.map((row) => row.option.key);

  it("shows everyday models and hides legacy and secondary catalogs until searched", () => {
    expect(
      labels(
        phoneModelCatalog({
          groups: [claude, router],
          appliedKey: "claudeAgent:opus",
          favoriteKeys: new Set(),
          query: "",
        }),
      ),
    ).toEqual(["claudeAgent:opus"]);
    expect(
      labels(
        phoneModelCatalog({
          groups: [claude, router],
          appliedKey: "claudeAgent:opus",
          favoriteKeys: new Set(),
          query: "o",
        }),
      ),
    ).toEqual(["claudeAgent:opus", "claudeAgent:old", "opencode:a", "opencode:b"]);
  });

  it("shows only favorites and the applied model when favorites are in reach", () => {
    const rows = phoneModelCatalog({
      groups: [claude, router],
      appliedKey: "claudeAgent:opus",
      favoriteKeys: new Set(["opencode:a"]),
      query: "",
    });
    expect(labels(rows)).toEqual(["claudeAgent:opus", "opencode:a"]);
    expect(rows.map((row) => row.showProvider)).toEqual([true, true]);
    expect(displayModelLabel("Claude Opus 5.5")).toBe("Opus 5.5");
    expect(
      labels(
        phoneModelCatalog({
          groups: [claude, router],
          appliedKey: null,
          favoriteKeys: new Set(["opencode:a"]),
          query: "",
        }),
      ),
    ).toEqual(["opencode:a"]);
  });

  it("falls back to the everyday list when no favorite is in reach", () => {
    expect(
      labels(
        phoneModelCatalog({
          groups: [claude, router],
          appliedKey: null,
          favoriteKeys: new Set(["codex:retired"]),
          query: "",
        }),
      ),
    ).toEqual(["claudeAgent:opus"]);
  });

  it("searches every model with favorites first", () => {
    expect(
      labels(
        phoneModelCatalog({
          groups: [claude, router],
          appliedKey: null,
          favoriteKeys: new Set(["opencode:a"]),
          query: "o",
        }),
      ),
    ).toEqual(["opencode:a", "claudeAgent:opus", "claudeAgent:old", "opencode:b"]);
  });
});

describe("effort slider", () => {
  const choices = [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }];

  it("places the thumb on the chosen stop", () => {
    expect(effortStopIndex(choices, "high")).toBe(2);
    expect(effortStopIndex(choices, "ultrathink")).toBe(0);
  });

  it("snaps a touch to the nearest stop and clamps at the ends", () => {
    const track = { start: 37, end: 305, count: 4 };
    expect(nearestEffortStop({ ...track, x: 37 })).toBe(0);
    expect(nearestEffortStop({ ...track, x: 140 })).toBe(1);
    expect(nearestEffortStop({ ...track, x: 230 })).toBe(2);
    expect(nearestEffortStop({ ...track, x: 400 })).toBe(3);
    expect(nearestEffortStop({ ...track, x: -10 })).toBe(0);
  });
});
