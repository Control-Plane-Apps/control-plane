// Canonical, unadorned links only. Claude encodes a 128-bit UUID as 22 base58
// digits. With fixed width and ASCII-ordered digits we can compare lexically.
const MAX_ARTIFACT_ID = "YcVfxkQb6JRzqk5kF2tNLv";

export function claudeArtifactDeepLink(url: string): string | undefined {
  const id = /^https:\/\/claude\.ai\/artifact\/([1-9A-HJ-NP-Za-km-z]{22})$/.exec(url)?.[1];
  return id && id <= MAX_ARTIFACT_ID ? `claude://claude.ai/artifact/${id}` : undefined;
}
