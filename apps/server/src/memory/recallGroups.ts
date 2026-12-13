// Compare only entries already visible to the caller. Ranking is for display,
// never evidence that a current decision has been withdrawn.
interface Entry {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly body: string;
  readonly scope: string;
  readonly type: string | null;
  readonly validFrom: string | null;
  readonly supersedes: readonly string[];
  readonly source?: string | undefined;
  readonly recordedBy?: string | undefined;
  readonly design?: string | undefined;
}

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const topicWords = (text: string) =>
  new Set(
    normalize(text)
      .split(/[^\p{L}\p{N}]+/u)
      .filter(
        (word) =>
          word.length > 2 &&
          !/^(the|and|for|use|with|always|never|from|should|only|not|don't|this|that|when|must)$/.test(
            word,
          ),
      ),
  );

export function displayOrder(a: Omit<Entry, "supersedes">, b: Omit<Entry, "supersedes">) {
  return (
    Number(b.type === "correction") - Number(a.type === "correction") ||
    Number(b.scope.startsWith("projects/")) - Number(a.scope.startsWith("projects/")) ||
    (b.validFrom ?? "").localeCompare(a.validFrom ?? "") ||
    a.id.localeCompare(b.id) ||
    a.path.localeCompare(b.path)
  );
}

function reference(entry: Entry) {
  return [
    entry.id,
    entry.scope,
    entry.type,
    entry.validFrom ?? "undated",
    entry.title,
    entry.path,
    entry.source,
    entry.recordedBy,
    entry.design,
  ]
    .filter(Boolean)
    .join(" | ")
    .replace(/\s+/g, " ");
}

export function recallGroups<T extends Entry>(visible: readonly T[], surface: "prompt" | "search") {
  const copies = new Map<string, T[]>();
  for (const entry of visible.toSorted(displayOrder)) {
    // Preserve case, whitespace in code, distinct labels and design targets.
    const key = JSON.stringify([entry.title.trim(), entry.body.trim(), entry.design]);
    const group = copies.get(key) ?? [];
    group.push(entry);
    copies.set(key, group);
  }
  const groups = [...copies.values()].map((members) => {
    const primary = members[0]!;
    return {
      primary,
      members,
      title: normalize(primary.title),
      words: topicWords(primary.title),
      parents: new Set(members.flatMap((m) => m.supersedes)),
    };
  });
  return groups.map((group) => {
    const related = groups.filter((other) => {
      if (group === other) return false;
      if (group.title === other.title) return true;
      if ([...group.parents].some((id) => other.parents.has(id))) return true;
      const shared = [...group.words].filter((word) => other.words.has(word)).length;
      return shared >= 2 && shared * 2 >= Math.max(group.words.size, other.words.size);
    });
    const notes = [
      ...(group.members.length > 1 || related.length
        ? ["Source: " + reference(group.primary)]
        : []),
      ...group.members.slice(1).map((copy) => "Same text: " + reference(copy)),
      ...related.flatMap(({ primary, members }) => [
        "Possible conflict, compare before applying: " +
          reference(primary) +
          (surface === "search" ? " | " + primary.body.replace(/\s+/g, " ").slice(0, 160) : ""),
        ...members.slice(1).map((copy) => "Same text as " + primary.id + ": " + reference(copy)),
      ]),
    ];
    return { ...group, notes };
  });
}
