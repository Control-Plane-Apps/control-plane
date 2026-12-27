// @effect-diagnostics globalDate:off globalTimers:off - The synchronous desktop attachment expires on both wall and monotonic time, even across sleep.
import {
  ServiceLeaseLost,
  contact,
  serviceProtocol,
  type ServiceStatus,
} from "./independentService.ts";

const validityMs = 2500;
const fastRediscoveries = 60;
const slowRediscoveryMs = 30_000;

// The renderer needs a synchronous compatibility decision. Only a response to
// this attachment's challenge can extend the deadline, measured from send time.
export function desktopServiceHealth(
  root: string,
  owner: ServiceStatus & { lease: string },
  request = contact,
  replace?: (owner: ServiceStatus, signal: AbortSignal) => Promise<void | "deferred">,
  onHealthy?: () => void,
) {
  // A Mac may suspend its monotonic clock during sleep.
  let fresh = () => false;
  let sequence = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;

  let failures = 0;
  let revoked = false;
  const attempted = new Set<string>();
  async function rediscover(attempt: number, signal: AbortSignal) {
    if (stopped || attempt !== sequence) return;
    try {
      const next = await request(root, "status", "", serviceProtocol, signal);
      if (signal.aborted || attempt !== sequence) return;
      if (next.generation !== owner.generation) revoked = true;
      if (next.ready && next.generation !== owner.generation && !attempted.has(next.generation)) {
        // Only a pre-dispatch deferral permits another claim. A lost reply
        // may already have issued a lease, so never replay it on a timer.
        attempted.add(next.generation);
        if ((await replace?.(next, signal)) === "deferred") attempted.delete(next.generation);
      }
    } catch {
      // A missing writer or an occupied lease is never permission to start one.
    }
    if (!stopped && attempt === sequence) await check();
  }

  async function check(watch = false): Promise<boolean> {
    if (stopped) return false;
    const attempt = ++sequence;
    clearTimeout(timer);
    pending?.abort();
    pending = new AbortController();
    const deadline = performance.now() + validityMs;
    const wallDeadline = Date.now() + validityMs;
    const timely = () => performance.now() < deadline && Date.now() < wallDeadline;
    const result = revoked
      ? undefined
      : await request(
          root,
          watch ? "watch" : "status",
          owner.lease,
          serviceProtocol,
          pending.signal,
        ).catch((error: unknown) => (error instanceof ServiceLeaseLost ? error : undefined));
    if (stopped || attempt !== sequence) return false;
    const status = result instanceof ServiceLeaseLost ? undefined : result;
    if (result instanceof ServiceLeaseLost || (status && status.generation !== owner.generation))
      revoked = true;
    const healthy =
      timely() &&
      status?.ready === true &&
      status.generation === owner.generation &&
      status.version === owner.version &&
      status.pid === owner.pid &&
      status.port === owner.port;
    fresh = healthy ? timely : () => false;
    if (healthy && failures > 0) onHealthy?.();
    failures = healthy ? 0 : failures + 1;
    // A prolonged outage still needs a way to find a replacement without
    // restarting the desktop. Back off the read-only status probes.
    const delay = failures > fastRediscoveries ? slowRediscoveryMs : 1000;
    const signal = pending.signal;
    timer =
      !healthy && replace
        ? setTimeout(() => void rediscover(attempt, signal), delay)
        : setTimeout(() => void check(healthy), healthy ? 0 : 1000);
    timer.unref();
    return healthy;
  }

  return {
    check,
    version: () => (fresh() ? owner.version : null),
    stop() {
      stopped = true;
      fresh = () => false;
      clearTimeout(timer);
      pending?.abort();
    },
  };
}
