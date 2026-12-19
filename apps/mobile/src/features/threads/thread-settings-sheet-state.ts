import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import type { ProviderInstanceId } from "@t3tools/contracts";

export type ModelFavorite = {
  readonly provider: ProviderInstanceId;
  readonly model: string;
};

export function modelFavoriteKey(provider: ProviderInstanceId, model: string): string {
  return `${provider}:${model}`;
}

export function toggleModelFavorite(
  favorites: ReadonlyArray<ModelFavorite>,
  option: ModelOption,
): ReadonlyArray<ModelFavorite> {
  const provider = option.selection.instanceId;
  const model = option.selection.model;
  return favorites.some((favorite) => favorite.provider === provider && favorite.model === model)
    ? favorites.filter((favorite) => favorite.provider !== provider || favorite.model !== model)
    : [...favorites, { provider, model }];
}

/** Keep catalog order within each group when favorites move to the front. */
export function favoritesFirst(
  models: ReadonlyArray<ModelOption>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  const favorites: ModelOption[] = [];
  const others: ModelOption[] = [];
  for (const model of models) {
    (favoriteKeys.has(model.key) ? favorites : others).push(model);
  }
  return [...favorites, ...others];
}

/** Match the terms a user can actually see or recognize in the model picker. */
export function modelMatchesCatalogQuery(input: {
  readonly model: ModelOption;
  readonly providerLabel: string;
  readonly query: string;
}): boolean {
  const query = input.query.trim().toLocaleLowerCase();
  if (query.length === 0) {
    return true;
  }

  return [
    input.model.label,
    input.model.subtitle,
    input.model.selection.model,
    input.providerLabel,
  ].some((value) => value.toLocaleLowerCase().includes(query));
}

/** A model can disappear while the picker is open. */
export function canCommitPendingModel(
  pending: ModelOption,
  groups: ReadonlyArray<ProviderGroup>,
): boolean {
  return groups.some((group) =>
    group.models.some((model) => model.key === pending.key && !model.isUnavailable),
  );
}

/**
 * Everyday harnesses the flat phone list always shows. Other catalogs
 * (OpenRouter and friends, often hundreds of models) appear while searching,
 * or when they hold the applied model or a favorite.
 */
const PRIMARY_PROVIDER_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
]);

/** Phone rows drop the "Claude " brand prefix, as the composer chip does. */
export function displayModelLabel(label: string): string {
  return label.replace(/^Claude /i, "");
}

/**
 * The flat model list of the phone Model sheet, matching web's picker
 * (`deriveModelPickerList`, Phone-Model board). An empty search shows the
 * favorites plus the applied model, so its check stays visible. With no
 * favorite in reach it shows every current model of the everyday catalogs
 * (legacy and unavailable ones hidden unless applied), so the list is never
 * empty. Typing searches every model, favorites first. Rows whose short label
 * repeats name their provider.
 */
export function phoneModelCatalog(input: {
  readonly groups: ReadonlyArray<ProviderGroup>;
  readonly appliedKey: string | null;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly query: string;
}): ReadonlyArray<{ readonly option: ModelOption; readonly showProvider: boolean }> {
  const searching = input.query.trim().length > 0;
  const hasFavorite =
    !searching &&
    input.groups.some((group) => group.models.some((model) => input.favoriteKeys.has(model.key)));
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const group of input.groups) {
    const groupVisible =
      searching ||
      group.models.some(
        (model) =>
          PRIMARY_PROVIDER_DRIVERS.has(model.providerDriver) || model.key === input.appliedKey,
      );
    for (const model of group.models) {
      if (seen.has(model.key)) continue;
      const applied = model.key === input.appliedKey;
      const pinned = applied || input.favoriteKeys.has(model.key);
      if (hasFavorite) {
        if (!pinned) continue;
      } else if (!searching) {
        if (!groupVisible && !applied) continue;
        if (!applied && (model.isLegacy || model.isUnavailable)) continue;
      } else if (
        !modelMatchesCatalogQuery({ model, providerLabel: group.providerLabel, query: input.query })
      ) {
        continue;
      }
      seen.add(model.key);
      models.push(model);
    }
  }
  const ordered = searching ? favoritesFirst(models, input.favoriteKeys) : models;
  const labelCounts = new Map<string, number>();
  for (const model of ordered) {
    const label = displayModelLabel(model.label);
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  return ordered.map((option) => ({
    option,
    showProvider: (labelCounts.get(displayModelLabel(option.label)) ?? 0) > 1,
  }));
}

/** Where the effort slider sits: the chosen stop, or the first when the value is not offered. */
export function effortStopIndex(
  choices: ReadonlyArray<{ readonly id: string }>,
  value: string | undefined,
): number {
  const index = choices.findIndex((choice) => choice.id === value);
  return index === -1 ? 0 : index;
}

/** The stop nearest a touch, for a track whose stops span `start` to `end`. */
export function nearestEffortStop(input: {
  readonly x: number;
  readonly start: number;
  readonly end: number;
  readonly count: number;
}): number {
  if (input.count <= 1 || input.end <= input.start) return 0;
  const step = (input.end - input.start) / (input.count - 1);
  const index = Math.round((input.x - input.start) / step);
  return Math.max(0, Math.min(input.count - 1, index));
}
