// Keep the compatibility boundary narrow. Drafts, identity, device and session
// state must never be copied by the generic local storage hook.
const preferences = new Set([
  "t3code:client-settings:v1",
  "t3code:theme-appearance-mode",
  "t3code:typography-advanced",
  "t3code:workspace-zoom-level",
  "t3code:last-editor",
  "t3code:last-enabled-project-grouping-mode",
  "t3code:last-invoked-script-by-project",
  "t3code:usage-page-preferences:v1",
  "t3code:provider-update-dismissals:v1",
  "t3code:version-mismatch-dismissals:v1",
  "t3code:remote-open-hint-seen",
  "t3code:connect-onboarding-opt-out:v1",
  "t3code:preview-panel-width",
  "t3code:pull-request-panel-width",
  "t3code.diffFileTreeOpen",
  "t3code.fileExplorerOpen",
  "t3code.pullRequestFileTreeOpen",
  "t3code.renderBrowserFile",
  "t3code.renderMarkdown",
  "t3code.renderTable",
  "t3.pullRequests.preferences",
]);

export function preferenceKey(key: string): string | undefined {
  if (
    preferences.has(key) ||
    key.startsWith("t3code:preview-panel-width:") ||
    key.startsWith("t3code:resume-compaction-dismissed:")
  ) {
    return key.replace(/^t3(?:code)?[:.]/, "control-plane:");
  }
  return undefined;
}

// An old tab can replace or delete its key without notifying a closed client.
// Commit there first. Tag each mirror in the same atomic write as its value so
// even a late or failed mirror write cannot undo an old client's reset. Only
// standalone (untagged) Control Plane values can seed a missing preference.
// Keep the inline appearance bootstrap in index.html in sync.
const MIRROR = "mirror:";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem"> &
  Partial<Pick<Storage, "removeItem">>;

// If an imported standalone value overlaps a rollback write, retire it without
// overwriting either value. The flag only ever moves in one direction, so a
// reader cannot overwrite a concurrent edit. Normal mirrors need no flag.
function retireStandalone(storage: PreferenceStorage, current: string) {
  const flag = "paired:" + current;
  if (storage.getItem(flag) !== null) return;
  try {
    storage.setItem(flag, "1");
  } catch {
    // At quota the shared key is already committed. Discard the obsolete copy.
    storage.removeItem?.(current);
  }
}

export function readPreference(storage: PreferenceStorage, key: string) {
  const shared = storage.getItem(key);
  const current = preferenceKey(key);
  if (!current) return shared;
  try {
    const value = storage.getItem(current);
    if (value === null || value.startsWith(MIRROR)) return shared;
    if (shared !== null) {
      retireStandalone(storage, current);
      return shared;
    }
    return storage.getItem("paired:" + current) === null ? value : null;
  } catch (cause) {
    if (shared !== null) return shared;
    throw cause;
  }
}

export function writePreference(storage: PreferenceStorage, key: string, value: string) {
  storage.setItem(key, value);
  const current = preferenceKey(key);
  if (!current) return;
  try {
    storage.setItem(current, MIRROR + value);
  } catch {
    // Quota can prevent a second copy. The shared write already committed.
    try {
      storage.removeItem?.(current);
    } catch {
      // Access may have been revoked after the shared write.
    }
  }
}

export function removePreference(storage: Pick<Storage, "removeItem">, key: string) {
  const current = preferenceKey(key);
  if (current) storage.removeItem(current);
  storage.removeItem(key);
}
