// This order is part of the fallback identity on every client. Append new marks
// to the library without changing the original twenty fallback slots.
export const PROJECT_MARK_IDS = [
  "twin",
  "moon",
  "arch",
  "cross",
  "peak",
  "diamond",
  "trio",
  "waves",
  "leaf",
  "ring",
  "petals",
  "stack",
  "sunset",
  "corner",
  "seed",
  "hex",
  "crescent",
  "ridge",
  "tile",
  "drop",
] as const;
export type ProjectMarkId = (typeof PROJECT_MARK_IDS)[number];

const knownMarks = new Set<string>(PROJECT_MARK_IDS);
const defaultMarks = new Map<string, ProjectMarkId>([
  ["hometrace", "arch"],
  ["control plane", "peak"],
  ["control-plane", "peak"],
  ["lucive", "leaf"],
  ["site", "twin"],
]);

export function resolveProjectMark(project: {
  readonly id: string;
  readonly title: string;
  readonly mark?: string | null | undefined;
}): ProjectMarkId {
  if (project.mark && knownMarks.has(project.mark)) return project.mark as ProjectMarkId;
  const named = defaultMarks.get(project.title.normalize("NFKC").trim().toLowerCase());
  if (named) return named;

  // FNV-1a over the UTF-16 code units of the immutable project ID.
  let hash = 2166136261;
  for (let index = 0; index < project.id.length; index++) {
    hash = Math.imul(hash ^ project.id.charCodeAt(index), 16777619);
  }
  return PROJECT_MARK_IDS[(hash >>> 0) % 20]!;
}
