import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

// Do not propagate alternate URLs, local paths, credentials or ambiguous ports.
// Require a complete hosted owner/path, with no relative path segments.
export function moveOriginKey(url: string) {
  const match =
    /^(?:(?:https:\/\/|ssh:\/\/git@)([a-z0-9.-]+)\/|git@([a-z0-9.-]+):)([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)\/?$/i.exec(
      url,
    );
  if (!match || match[3]!.split("/").some((part) => part === "." || part === "..")) return null;
  const key = normalizeGitRemoteUrl(url);
  return /^[a-z0-9.-]+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(key) ? key : null;
}
