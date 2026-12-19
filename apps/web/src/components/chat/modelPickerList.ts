import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { providerModelKey, sortProviderModelItems } from "../../modelOrdering";
import { buildModelPickerSearchText, scoreModelPickerSearch } from "./modelPickerSearch";

export type ModelPickerItem = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  badge?: "new";
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  continuationGroupKey?: string | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
};

function searchable(model: ModelPickerItem, isFavorite: boolean) {
  return {
    name: model.name,
    ...(model.shortName ? { shortName: model.shortName } : {}),
    ...(model.subProvider ? { subProvider: model.subProvider } : {}),
    driverKind: model.driverKind,
    providerDisplayName: model.instanceDisplayName,
    isFavorite,
  };
}

/**
 * The model picker's single flat list. An empty search shows the favorites
 * across every provider (plus the active model, so its check stays visible).
 * With no favorites in reach it shows every current model, so the list is
 * never empty while any model is available. Typing searches every model.
 */
export function deriveModelPickerList(input: {
  /** Selectable models across instances, already narrowed to a locked provider. */
  models: ReadonlyArray<ModelPickerItem>;
  favoriteKeys: ReadonlySet<string>;
  activeModelKey: string | null;
  instanceOrder: ReadonlyArray<ProviderInstanceId>;
  query: string;
}): ModelPickerItem[] {
  const keyOf = (model: ModelPickerItem) => providerModelKey(model.instanceId, model.slug);

  if (input.query.trim()) {
    return input.models
      .flatMap((model) => {
        const isFavorite = input.favoriteKeys.has(keyOf(model));
        const score = scoreModelPickerSearch(searchable(model, isFavorite), input.query);
        if (score === null) return [];
        const tieBreaker = buildModelPickerSearchText(searchable(model, isFavorite));
        return [{ model, score, isFavorite, tieBreaker }];
      })
      .toSorted(
        (a, b) =>
          a.score - b.score ||
          (a.isFavorite === b.isFavorite ? 0 : a.isFavorite ? -1 : 1) ||
          a.tieBreaker.localeCompare(b.tieBreaker),
      )
      .map((ranked) => ranked.model);
  }

  const favorites = input.models.filter(
    (model) => input.favoriteKeys.has(keyOf(model)) || keyOf(model) === input.activeModelKey,
  );
  const hasFavorite = favorites.some((model) => input.favoriteKeys.has(keyOf(model)));
  const shown = hasFavorite
    ? favorites
    : input.models.filter((model) => !model.isLegacy || keyOf(model) === input.activeModelKey);
  return sortProviderModelItems(shown, { instanceOrder: input.instanceOrder });
}

/** Display names shown by more than one row, which need their provider to tell them apart. */
export function ambiguousModelPickerNames(
  models: ReadonlyArray<ModelPickerItem>,
  displayName: (model: ModelPickerItem) => string,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const model of models) {
    const name = displayName(model);
    if (seen.has(name)) ambiguous.add(name);
    seen.add(name);
  }
  return ambiguous;
}
