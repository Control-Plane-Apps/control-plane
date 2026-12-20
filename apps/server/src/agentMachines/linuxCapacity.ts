import type { AgentWorkloadEstimate } from "@t3tools/contracts";

const MiB = 1024 ** 2;

// Keep the cold cushion until we have several distinct, recent observations.
// A burst can increase it immediately. Quiet periods release the extra margin
// once the burst leaves the window. Concurrent reads do not count as elapsed time.
export function makeLinuxMargin() {
  const points: { at: number; available: number }[] = [];
  return (at: number, available: number, cold: number, stressed: boolean) => {
    const last = points.at(-1);
    if (last && at < last.at) return cold;
    if (stressed || (last && at - last.at > 6000)) points.length = 0;
    if (stressed) return cold;
    if (last && at - last.at < 500) last.available = Math.min(available, last.available);
    else points.push({ at, available });
    while (points[0] && points[0].at < at - 30_000) points.shift();
    const first = points[0];
    if (!first || points.length < 5 || at - first.at < 4000) return cold;
    let drop = 0;
    let previous = first;
    for (const point of points) {
      drop = Math.max(drop, previous.available - point.available);
      previous = point;
    }
    return Math.min(cold, Math.floor(cold / 2) + 2 * drop);
  };
}

// Each observation is growth during one turn, never total resident usage.
// Keep a bounded recent high water mark per workload. A partial observation
// can raise a prediction but cannot displace the caller's estimate.
export function makeWorkloadHistory() {
  const history = new Map<string, number[]>();
  const observe = (workload: string, growth: number) => {
    if (!Number.isSafeInteger(growth) || growth <= 0) return;
    const peaks = history.get(workload) ?? [];
    peaks.push(growth);
    if (peaks.length > 16) peaks.shift();
    history.delete(workload);
    history.set(workload, peaks);
    if (history.size > 128) {
      const oldest = history.keys().next().value;
      if (oldest !== undefined) history.delete(oldest);
    }
  };
  const estimate = (request?: AgentWorkloadEstimate) => {
    const peaks = request ? history.get(request.workload) : undefined;
    const predicted = peaks ? Math.ceil(Math.max(...peaks) * 1.25) : 0;
    return Math.max(request?.bytes ?? 512 * MiB, predicted);
  };
  return { observe, estimate };
}
