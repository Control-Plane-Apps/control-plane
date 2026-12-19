import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerModelKey } from "../../modelOrdering";
import {
  ambiguousModelPickerNames,
  deriveModelPickerList,
  type ModelPickerItem,
} from "./modelPickerList";

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

function model(
  instanceId: ProviderInstanceId,
  slug: string,
  name: string,
  extra: Partial<ModelPickerItem> = {},
): ModelPickerItem {
  const driver = instanceId === codexId ? "codex" : "claudeAgent";
  return {
    slug,
    name,
    instanceId,
    driverKind: ProviderDriverKind.make(driver),
    instanceDisplayName: driver === "codex" ? "Codex" : "Claude",
    ...extra,
  };
}

const astra = model(codexId, "gpt-6.3-astra", "GPT-6.3 Astra");
const sol = model(codexId, "gpt-6.1-sol", "GPT-6.1 Sol");
const opus = model(claudeId, "claude-opus-5-5", "Claude Opus 5.5");
const fable = model(claudeId, "claude-fable-5-2", "Claude Fable 5.2");
const haiku = model(claudeId, "claude-haiku-4", "Claude Haiku 4", { isLegacy: true });
const all = [astra, sol, opus, fable, haiku];
const order = [claudeId, codexId];
const key = (item: ModelPickerItem) => providerModelKey(item.instanceId, item.slug);
const slugs = (items: ReadonlyArray<ModelPickerItem>) => items.map((item) => item.slug);

function derive(overrides: Partial<Parameters<typeof deriveModelPickerList>[0]> = {}) {
  return deriveModelPickerList({
    models: all,
    favoriteKeys: new Set([key(opus), key(fable), key(astra)]),
    activeModelKey: key(opus),
    instanceOrder: order,
    query: "",
    ...overrides,
  });
}

describe("deriveModelPickerList", () => {
  it("lists favorites across providers in instance order with an empty search", () => {
    expect(slugs(derive())).toEqual([opus.slug, fable.slug, astra.slug]);
  });

  it("keeps the active model visible when it is not a favorite", () => {
    expect(slugs(derive({ activeModelKey: key(sol) }))).toEqual([
      opus.slug,
      fable.slug,
      astra.slug,
      sol.slug,
    ]);
  });

  it("searches every model, so non-favorites stay reachable", () => {
    expect(slugs(derive({ query: "sol" }))).toEqual([sol.slug]);
    expect(slugs(derive({ query: "haiku" }))).toEqual([haiku.slug]);
  });

  it("searches model names only, so luna finds Luna and no legacy Claude", () => {
    const luna = model(codexId, "gpt-5.6-luna", "GPT-5.6 Luna");
    const legacySonnet = model(claudeId, "claude-sonnet-4", "Claude Sonnet 4 (Legacy)", {
      isLegacy: true,
    });
    expect(slugs(derive({ models: [...all, luna, legacySonnet], query: "luna" }))).toEqual([
      luna.slug,
    ]);
    expect(slugs(derive({ query: "codex" }))).toEqual([]);
  });

  it("shows every current model when there are no favorites", () => {
    expect(slugs(derive({ favoriteKeys: new Set() }))).toEqual([
      opus.slug,
      fable.slug,
      astra.slug,
      sol.slug,
    ]);
  });

  it("falls back to every model when no favorite is in reach", () => {
    const stale = new Set([providerModelKey(codexId, "retired-model")]);
    expect(derive({ favoriteKeys: stale, activeModelKey: null })).toHaveLength(4);
  });

  it("never renders empty for the active Claude model with only Claude favorites", () => {
    const claudeOnly = [opus, fable];
    const list = derive({
      models: claudeOnly,
      favoriteKeys: new Set([key(opus)]),
      activeModelKey: key(opus),
    });
    expect(slugs(list)).toEqual([opus.slug]);
    expect(
      slugs(
        derive({ models: claudeOnly, favoriteKeys: new Set([key(astra)]), activeModelKey: null }),
      ),
    ).toEqual([opus.slug, fable.slug]);
  });
});

describe("ambiguousModelPickerNames", () => {
  it("flags only names shown by more than one row", () => {
    const personal = { ...opus, instanceId: ProviderInstanceId.make("claude_personal") };
    expect([...ambiguousModelPickerNames([opus, personal, astra], (item) => item.name)]).toEqual([
      opus.name,
    ]);
  });
});
