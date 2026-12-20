import { useLayoutEffect, useMemo, useReducer } from "react";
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
  const [epoch, refresh] = useReducer((n: number) => n + 1, 0);
  const current = state?.revision;
  const available = state !== undefined;
  const captured = useMemo(() => {
    if (!threadKey || !composing) return;
    const stored = storage.getItem(key(threadKey));
    const revision = typeof stored === "string" ? Number(stored) : NaN;
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : (current ?? 0);
  }, [threadKey, composing, current, epoch]);
  useLayoutEffect(() => {
    if (!threadKey) return;
    if (!composing) storage.removeItem(key(threadKey));
    else if (captured !== undefined) restoreQuietDraft(threadKey, captured);
  }, [threadKey, captured, available, composing]);
  return {
    revision: available ? (captured ?? current) : undefined,
    switchRevision: () => {
      if (threadKey && current !== undefined) {
        restoreQuietDraft(threadKey, current);
        refresh();
      }
    },
  };
}
