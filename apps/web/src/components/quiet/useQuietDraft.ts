import { useLayoutEffect, useState } from "react";
import type { QuietThreadState } from "@t3tools/contracts";
import { resolveStorage } from "../../lib/storage";

// Store the revision alongside the persisted draft, never a second copy
// of the questions. Queued messages carry the same reference independently.
const storage = resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
const key = (threadKey: string) => "t3code:quiet-draft:v1:" + threadKey;
export function restoreQuietDraft(threadKey: string, revision: number) {
  storage.setItem(key(threadKey), String(revision));
}

export function useQuietDraft(
  threadKey: string | null,
  state: QuietThreadState | undefined,
  composing: boolean,
) {
  const current = state?.revision;
  // A mounted, nonempty composer may contain an older unversioned draft.
  // Only an observed empty-to-editing transition can bind a fresh draft.
  const [binding, setBinding] = useState(() => readBinding(threadKey, composing, 0));
  let active = binding;
  if (binding.threadKey !== threadKey || binding.composing !== composing) {
    active = readBinding(
      threadKey,
      composing,
      binding.threadKey === threadKey ? (current ?? 0) : 0,
    );
    setBinding(active);
  }
  const captured = active.revision;
  useLayoutEffect(() => {
    if (!threadKey) return;
    if (!composing) storage.removeItem(key(threadKey));
    else if (captured !== undefined) restoreQuietDraft(threadKey, captured);
  }, [threadKey, captured, composing]);
  return {
    revision: state ? (captured ?? current) : undefined,
    switchRevision: () => {
      if (threadKey && current !== undefined && composing) {
        restoreQuietDraft(threadKey, current);
        setBinding({ threadKey, composing, revision: current });
      }
    },
  };
}

function readBinding(threadKey: string | null, composing: boolean, fallback: number) {
  if (!threadKey || !composing) return { threadKey, composing, revision: undefined };
  const stored = storage.getItem(key(threadKey));
  const revision = typeof stored === "string" && /^\d+$/.test(stored) ? Number(stored) : NaN;
  return { threadKey, composing, revision: Number.isSafeInteger(revision) ? revision : fallback };
}
