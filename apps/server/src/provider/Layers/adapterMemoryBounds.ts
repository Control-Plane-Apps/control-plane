import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/schema";

export const DEFAULT_MAX_RETAINED_TURNS = 16;
export const DEFAULT_MAX_RETAINED_TURN_ITEMS = 16;
export const DEFAULT_MAX_RETAINED_PROMPT_BLOCKS = 16;
export const DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS = 1_024;

interface KeyedSemaphoreEntry {
  readonly semaphore: Semaphore.Semaphore;
  users: number;
}

export interface KeyedSemaphore<K> {
  readonly withPermit: <A, E, R>(
    key: K,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly size: () => number;
}

/**
 * Reference-counted per-key mutex. Entries are created on demand and removed
 * automatically once no fiber holds or waits on that key.
 */
export function makeKeyedSemaphore<K>(): KeyedSemaphore<K> {
  const entries = new Map<K, KeyedSemaphoreEntry>();

  return {
    withPermit: <A, E, R>(key: K, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const entry = entries.get(key) ?? {
            semaphore: Semaphore.makeUnsafe(1),
            users: 0,
          };
          entry.users += 1;
          entries.set(key, entry);
          return entry;
        }),
        (entry) => entry.semaphore.withPermit(effect),
        (entry) =>
          Effect.sync(() => {
            entry.users -= 1;
            if (entry.users <= 0 && entries.get(key) === entry) {
              entries.delete(key);
            }
          }),
      ),
    size: () => entries.size,
  };
}

/**
 * Inserts or refreshes `key` as most-recent in `map`, then evicts oldest
 * evictable entries while `map.size > maxSize`.
 */
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
  canEvict?: (key: K, value: V) => boolean,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size <= maxSize) {
    return;
  }
  for (const [candidateKey, candidateValue] of map) {
    if (map.size <= maxSize) {
      break;
    }
    if (candidateKey === key) {
      continue;
    }
    if (canEvict && !canEvict(candidateKey, candidateValue)) {
      continue;
    }
    map.delete(candidateKey);
  }
}

/**
 * Inserts or refreshes `value` as most-recent in `set`, then evicts oldest
 * evictable entries while `set.size > maxSize`.
 */
export function addBoundedSetEntry<V>(
  set: Set<V>,
  value: V,
  maxSize: number,
  canEvict?: (value: V) => boolean,
): void {
  if (set.has(value)) {
    set.delete(value);
  }
  set.add(value);
  if (set.size <= maxSize) {
    return;
  }
  for (const candidate of set) {
    if (set.size <= maxSize) {
      break;
    }
    if (candidate === value) {
      continue;
    }
    if (canEvict && !canEvict(candidate)) {
      continue;
    }
    set.delete(candidate);
  }
}

export function pushBoundedTurn<T>(
  turns: Array<T>,
  turn: T,
  maxTurns: number = DEFAULT_MAX_RETAINED_TURNS,
): void {
  turns.push(turn);
  if (turns.length > maxTurns) {
    turns.splice(0, turns.length - maxTurns);
  }
}

export function pushBoundedTurnItem<T>(
  items: Array<T>,
  item: T,
  maxItems: number = DEFAULT_MAX_RETAINED_TURN_ITEMS,
): void {
  items.push(item);
  if (items.length > maxItems) {
    items.splice(0, items.length - maxItems);
  }
}

function slimAcpContentBlock(block: EffectAcpSchema.ContentBlock): Record<string, unknown> {
  switch (block.type) {
    case "text":
      return {
        type: "text",
        text:
          block.text.length <= DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS
            ? block.text
            : `${block.text.slice(0, DEFAULT_MAX_RETAINED_TURN_TEXT_CHARS)}...`,
      };
    case "image":
    case "audio":
      return {
        type: block.type,
        mimeType: block.mimeType,
      };
    case "resource_link":
      return {
        type: block.type,
        uri: block.uri,
      };
    case "resource":
      return {
        type: block.type,
        resource: {
          uri: block.resource.uri,
          ...(block.resource.mimeType !== undefined ? { mimeType: block.resource.mimeType } : {}),
        },
      };
  }
}

export function slimAcpPromptTurnItem(
  promptParts: ReadonlyArray<EffectAcpSchema.ContentBlock>,
  result: EffectAcpSchema.PromptResponse,
): {
  readonly prompt: ReadonlyArray<Record<string, unknown>>;
  readonly result: { readonly stopReason?: EffectAcpSchema.PromptResponse["stopReason"] };
} {
  return {
    prompt: promptParts
      .slice(0, DEFAULT_MAX_RETAINED_PROMPT_BLOCKS)
      .map((block) => slimAcpContentBlock(block)),
    result:
      result.stopReason !== undefined ? { stopReason: result.stopReason } : {},
  };
}
