// Keep recent thread snapshots for back navigation while capping idle retention.
// Live subscriptions end when the last detail consumer leaves.
export const THREAD_SNAPSHOT_IDLE_TTL_MS = 60_000;

// Maximum number of inactive thread snapshots retained per registry before the
// oldest idle snapshots are evicted immediately.
export const MAX_INACTIVE_THREAD_SNAPSHOTS = 8;
