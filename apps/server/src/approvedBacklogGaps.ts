type BacklogRow = {
  projectId: string;
  assignmentId: string;
  phaseId: string;
  attempt: number;
  owner: string;
  status: "pending" | "claimed" | "sent" | "started" | "completed" | "stopped";
  reason: string | null;
};

const reasons = {
  pending: "Ready to claim",
  claimed: "Delivery unconfirmed",
  sent: "Start unconfirmed",
};

const progress = { pending: 0, claimed: 1, sent: 2 };

type Candidate = { owner: string; status: keyof typeof reasons };

export function idleGaps(rows: readonly BacklogRow[], seen: ReadonlySet<string>) {
  // A blocked or active/finished observation vetoes stale gaps for the same attempt.
  const attempts = new Map<string, Candidate | null>();
  for (const { projectId, assignmentId, phaseId, attempt, owner, status, reason } of rows) {
    const key = JSON.stringify([projectId, assignmentId, phaseId, attempt]);
    const previous = attempts.get(key);
    if (seen.has(key) || previous === null) continue;

    if (
      status === "started" ||
      status === "completed" ||
      status === "stopped" ||
      (status === "pending" && reason !== null)
    ) {
      attempts.set(key, null);
      continue;
    }

    // Prefer the furthest handoff, breaking duplicate owner ties consistently.
    if (
      !previous ||
      progress[status] > progress[previous.status] ||
      (status === previous.status && owner < previous.owner)
    ) {
      attempts.set(key, { owner, status });
    }
  }

  return [...attempts.keys()].sort().flatMap((key) => {
    const candidate = attempts.get(key);
    return candidate ? [{ key, owner: candidate.owner, reason: reasons[candidate.status] }] : [];
  });
}
