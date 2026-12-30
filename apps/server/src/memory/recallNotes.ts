import type { LedgerMemory } from "./schema.ts";

/** All the notes in one recall answer together. The best results get theirs first. */
const NOTES_BUDGET_BYTES = 1_024;
/** Conflicts named per result. A broad title can overlap with dozens. */
const MAX_CONFLICTS = 3;
const NOTES_CUT = "More possible conflicts not listed";

const COMMON_WORDS =
  /^(the|and|for|use|with|always|never|from|should|only|not|don't|this|that|when|must)$/;

const describe = (memory: LedgerMemory) => {
  const title = memory.title.trim().replace(/\s+/g, " ");
  return {
    memory,
    title,
    label: `${memory.id}, ${memory.validFrom}`,
    words: new Set(
      title
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 2 && !COMMON_WORDS.test(word)),
    ),
  };
};
type Described = ReturnType<typeof describe>;

const sameText = (a: Described, b: Described) =>
  a.memory.title.trim() === b.memory.title.trim() &&
  a.memory.body.trim() === b.memory.body.trim() &&
  a.memory.design === b.memory.design;

const replaces = (a: Described, b: Described) => a.memory.supersedes.includes(b.memory.id);

/** Guessed from titles and what each one replaced, so a pair can still be compatible. */
function mayConflict(a: Described, b: Described) {
  if (a.title.toLowerCase() === b.title.toLowerCase()) return true;
  if (a.memory.supersedes.some((id) => b.memory.supersedes.includes(id))) return true;
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared++;
  return shared >= 2 && shared * 2 >= Math.max(a.words.size, b.words.size);
}

/**
 * What to know before applying each of `shown`: its exact copies and possible conflicts
 * among `visible`, with IDs and dates. Each pair is named once per answer.
 */
export function recallNotes(
  shown: ReadonlyArray<LedgerMemory>,
  visible: ReadonlyArray<LedgerMemory>,
): string[][] {
  const all = new Map(visible.map((memory) => [memory, describe(memory)]));
  const done = new Set<LedgerMemory>();
  let left = NOTES_BUDGET_BYTES - NOTES_CUT.length;
  return shown.map((memory) => {
    const notes: string[] = [];
    if (left < 0) return notes;
    const own = all.get(memory)!;
    done.add(memory);
    const copies: string[] = [];
    const conflicts: string[] = [];
    for (const other of all.values()) {
      if (done.has(other.memory)) continue;
      const conflict = `Possible conflict: ${own.label} | ${other.label}, ${other.title}`;
      if (sameText(own, other)) copies.push(`Same text: ${own.label} | ${other.label}`);
      // One names the other as replaced, yet both are live: the likeliest conflict.
      else if (replaces(own, other) || replaces(other, own)) conflicts.unshift(conflict);
      else if (mayConflict(own, other)) conflicts.push(conflict);
    }
    const more = conflicts.length - MAX_CONFLICTS;
    for (const note of [
      ...copies,
      ...conflicts.slice(0, MAX_CONFLICTS),
      ...(more > 0 ? [`${more} more possible conflicts`] : []),
    ]) {
      left -= Buffer.byteLength(note);
      if (left < 0) return [...notes, NOTES_CUT];
      notes.push(note);
    }
    return notes;
  });
}
