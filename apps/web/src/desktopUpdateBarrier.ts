// Keep unsent user intent in its existing owner. Never serialize attachments
// or automatically resubmit an ambiguous command during a desktop update.
export function makeUpdateBarrier(hasQueued: () => boolean) {
  let pending = 0;
  const checks = new Set<() => boolean>();
  let lastAttempt = 0;
  let cancelledThrough = 0;
  let reserved: number | undefined;
  let committed: number | undefined;
  const busy = () => pending > 0 || hasQueued() || Array.from(checks).some((check) => check());
  return {
    observeDraft(check: () => boolean) {
      checks.add(check);
      return () => {
        checks.delete(check);
      };
    },
    reserve(id: number) {
      // A delayed invocation cannot resurrect a cancelled or superseded attempt.
      if (!Number.isSafeInteger(id) || id <= lastAttempt || committed !== undefined) return false;
      lastAttempt = id;
      reserved = undefined;
      if (busy()) return "busy";
      reserved = id;
      return true;
    },
    commit(id: number) {
      if (id <= cancelledThrough || id !== lastAttempt || committed !== undefined) return false;
      if (reserved !== id || busy()) return "busy";
      committed = id;
      return true;
    },
    release(id: number) {
      if (!Number.isSafeInteger(id)) return false;
      lastAttempt = Math.max(id, lastAttempt);
      cancelledThrough = Math.max(id, cancelledThrough);
      if (reserved === id) reserved = undefined;
      if (committed === id) committed = undefined;
      return true;
    },
    send<T extends unknown[]>(
      submit: (...args: T) => Promise<void>,
      ...args: T
    ): false | Promise<void> {
      if (committed !== undefined) return false;
      // Send wins even if the call completes before main receives reserve().
      reserved = undefined;
      pending++;
      return (async () => {
        try {
          await submit(...args);
        } finally {
          pending--;
        }
      })();
    },
  };
}
