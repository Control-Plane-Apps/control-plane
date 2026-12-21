import { contact, serviceProtocol, type ServiceStatus } from "./independentService.ts";

const validityMs = 2500;

// The renderer needs a synchronous compatibility decision. Only a response to
// this attachment's challenge can extend the deadline, measured from send time.
export function desktopServiceHealth(
  root: string,
  owner: ServiceStatus & { lease: string },
  request = contact,
) {
  // A Mac may suspend its monotonic clock during sleep.
  let fresh = () => false;
  let sequence = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;

  async function check(watch = false): Promise<boolean> {
    if (stopped) return false;
    const attempt = ++sequence;
    clearTimeout(timer);
    pending?.abort();
    pending = new AbortController();
    const deadline = performance.now() + validityMs;
    const wallDeadline = Date.now() + validityMs;
    const timely = () => performance.now() < deadline && Date.now() < wallDeadline;
    const status = await request(
      root,
      watch ? "watch" : "status",
      owner.lease,
      serviceProtocol,
      pending.signal,
    ).catch(() => undefined);
    if (stopped || attempt !== sequence) return false;
    const healthy =
      timely() &&
      status?.ready === true &&
      status.generation === owner.generation &&
      status.version === owner.version &&
      status.pid === owner.pid &&
      status.port === owner.port;
    fresh = healthy ? timely : () => false;
    timer = setTimeout(() => void check(healthy), healthy ? 0 : 1000);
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
