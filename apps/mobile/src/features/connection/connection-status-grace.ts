export const CONNECTION_STATUS_GRACE_MS = 5_000;

/** One foreground interruption. Disposal cancels stale notifications. */
export function scheduleConnectionStatus(show: () => void): () => void {
  const timer = setTimeout(show, CONNECTION_STATUS_GRACE_MS);
  return () => clearTimeout(timer);
}

export function startConnectionStatusGrace(input: {
  readonly pending: boolean;
  readonly immediate: boolean;
  readonly show: (visible: boolean) => void;
}) {
  let active: boolean | undefined;
  let cancel: (() => void) | undefined;
  return {
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      cancel?.();
      input.show(input.pending && input.immediate);
      if (active && input.pending && !input.immediate) {
        cancel = scheduleConnectionStatus(() => input.show(true));
      }
    },
    dispose: () => cancel?.(),
  };
}
