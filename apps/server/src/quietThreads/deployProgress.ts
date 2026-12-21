import type {
  QuietProgress,
  QuietProgressItem,
  RemoteAgentRecord,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import type { AgentProgressRow } from "./agentProgress.ts";

/** A local thread in a coordinator's reach, with its creator and settlement. */
export interface ProgressThread {
  readonly threadId: string;
  readonly creator: string | null;
  readonly title: string;
  readonly settled: boolean;
}

export interface ProgressPullRequest {
  readonly threadId: string;
  readonly url: string;
  readonly number: number;
  readonly snapshot: ThreadPullRequestSnapshot | null;
}

export interface ProgressInput {
  readonly coordinator: string;
  readonly projectId: string;
  readonly threads: readonly ProgressThread[];
  readonly phases: ReadonlyMap<string, AgentProgressRow>;
  readonly pullRequests: readonly ProgressPullRequest[];
  readonly records: readonly RemoteAgentRecord[];
  /** False when the linked agent store could not be read this round. */
  readonly verified: boolean;
  readonly self: { readonly version: string; readonly label: string };
}

const VERSION = /\b(\d+)\.(\d+)\.(\d+)\b/g;
const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;

function versions(text: string) {
  return [...text.matchAll(VERSION)].map((m) => m[0]);
}

function newest(found: readonly string[]) {
  const parse = (v: string) => v.split(".").map(Number);
  return found.toSorted((a, b) => {
    const [x, y] = [parse(a), parse(b)];
    return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!;
  })[0];
}

function pullRequestText(pr: ProgressPullRequest) {
  const s = pr.snapshot;
  return s ? [s.title, s.headBranch, s.baseBranch].join(" ") : "";
}

function pullRequestStage(
  pr: ProgressPullRequest,
  deploy: boolean,
): Pick<QuietProgressItem, "stage" | "next"> {
  const s = pr.snapshot;
  if (!s) return { stage: "unknown", next: "Waiting for its first status sync" };
  if (s.state === "merged")
    return deploy ? { stage: "merged", next: "Ships with the release" } : { stage: "merged" };
  if (s.isDraft) return { stage: "draft", next: "Mark ready for review" };
  if (s.checksState === "failing") return { stage: "checks-failing", next: "Fix failing checks" };
  if (s.reviewDecision === "changes-requested")
    return { stage: "changes-requested", next: "Address review comments" };
  if (s.reviewDecision === "approved") return { stage: "approved", next: "Merge" };
  if (s.reviewDecision === "review-required") return { stage: "in-review", next: "Review" };
  return { stage: "pr-open", next: "Review and merge" };
}

// Only a phase the projection or the linked registry recorded. A finished
// turn is a report, never a completed item.
function localStage(row: AgentProgressRow | undefined): Pick<QuietProgressItem, "stage" | "next"> {
  if (!row) return { stage: "unknown" };
  if (row.pendingInput > 0) return { stage: "needs-input", next: "Answer its request" };
  if (row.session === "error" || row.turnState === "error")
    return { stage: "failed", next: "Check the failure" };
  if (row.session === "running" || row.session === "starting") {
    const step = row.plan?.find((s) => s.status === "inProgress")?.step.trim();
    return { stage: "in-progress", next: step ? clip(step, 90) : "Waiting for its report" };
  }
  if (row.turnState === "completed") return { stage: "reported", next: "Verify its report" };
  return { stage: "unknown" };
}

function linkedStage(
  r: RemoteAgentRecord,
  verified: boolean,
): Pick<QuietProgressItem, "stage" | "next"> {
  if (!verified) return { stage: "unknown", next: "Linked status is unavailable" };
  if (r.state === "pending") return { stage: "waiting", next: "Placement on a machine" };
  if (r.unreachableSince || r.lastPhase === "stale")
    return { stage: "unknown", next: "Reconnect to its machine" };
  if (r.lastPhase === "waiting_for_input" || r.lastPhase === "waiting_for_approval")
    return { stage: "needs-input", next: "Answer its request" };
  if (r.lastPhase === "failed" || r.assignment?.outcome === "failed")
    return { stage: "failed", next: "Check the failure" };
  if (r.lastPhase === "running" || r.lastPhase === "starting")
    return { stage: "in-progress", next: "Waiting for its report" };
  if (r.lastPhase === "completed" || (r.lastPhase === "idle" && r.lastActivityAt))
    return { stage: "reported", next: "Verify its report" };
  return { stage: "unknown" };
}

const ORDER = [
  "needs-input",
  "failed",
  "checks-failing",
  "changes-requested",
  "unknown",
  "waiting",
  "in-progress",
  "draft",
  "reported",
  "pr-open",
  "in-review",
  "approved",
  "merged",
];

/**
 * The coordinator's verified scope toward its next deploy or milestone:
 * live agents it owns (directly or through its managers) and the pull
 * requests linked to them or to the coordinator. A version named by live
 * work or an open pull request makes it a deploy. Settled threads and the
 * coordinator's own links count only while open or when they name that
 * version, so earlier releases never inflate the count.
 */
export function deployProgress(input: ProgressInput): Omit<QuietProgress, "updatedAt"> | undefined {
  const { coordinator, projectId, threads, phases, records, verified } = input;
  const local = new Set(threads.map((t) => t.threadId));
  const linked = records.filter(
    (r) => r.homeProjectId === projectId && !r.stoppingAt && !local.has(r.threadId),
  );
  const managers = new Set([
    ...threads.filter((t) => t.creator === coordinator).map((t) => t.threadId),
    ...linked
      .filter((r) => r.creatorThreadId === coordinator && r.state === "open")
      .map((r) => r.threadId),
  ]);
  const owned = (creator: string | null) =>
    creator !== null && (creator === coordinator || managers.has(creator));
  const ownedThreads = threads.filter((t) => t.threadId !== coordinator && owned(t.creator));
  const ownedLinked = linked.filter(
    (r) => (r.state === "open" || r.state === "pending") && owned(r.creatorThreadId),
  );
  const parents = new Set([
    ...ownedThreads.flatMap((t) => (t.settled ? [] : [t.creator])),
    ...ownedLinked.map((r) => r.creatorThreadId),
  ]);
  const live = ownedThreads.filter((t) => !t.settled);
  const byThread = new Map<string, ProgressPullRequest[]>();
  for (const pr of input.pullRequests) {
    if (pr.snapshot?.state === "closed") continue;
    const list = byThread.get(pr.threadId) ?? [];
    list.push(pr);
    byThread.set(pr.threadId, list);
  }
  const target = newest([
    ...live.flatMap((t) => versions(t.title)),
    ...ownedLinked.flatMap((r) => versions(r.title)),
    ...[...byThread.values()]
      .flat()
      .filter((pr) => pr.snapshot?.state === "open")
      .flatMap((pr) => versions(pullRequestText(pr))),
  ]);
  const deploy = target !== undefined;
  const items: QuietProgressItem[] = [];
  const seen = new Set<string>();
  const addPullRequests = (prs: readonly ProgressPullRequest[]) => {
    for (const pr of prs) {
      if (seen.has(pr.url)) continue;
      seen.add(pr.url);
      items.push({
        id: pr.url,
        title: clip(pr.snapshot?.title ?? "PR #" + pr.number, 90),
        url: pr.url,
        ...pullRequestStage(pr, deploy),
      });
    }
  };
  // Earlier work stays out unless it is still open or names this version.
  const inScope = (pr: ProgressPullRequest) =>
    pr.snapshot?.state === "open" ||
    (target !== undefined && versions(pullRequestText(pr)).includes(target));
  for (const t of live) {
    const prs = byThread.get(t.threadId) ?? [];
    if (prs.length) {
      addPullRequests(prs);
      continue;
    }
    // A manager with workers is coordination. Its workers are the items.
    if (parents.has(t.threadId)) continue;
    items.push({ id: t.threadId, title: clip(t.title, 90), ...localStage(phases.get(t.threadId)) });
  }
  for (const t of ownedThreads.filter((t) => t.settled))
    addPullRequests((byThread.get(t.threadId) ?? []).filter(inScope));
  addPullRequests((byThread.get(coordinator) ?? []).filter(inScope));
  for (const r of ownedLinked) {
    if (parents.has(r.threadId)) continue;
    items.push({ id: r.threadId, title: clip(r.title, 90), ...linkedStage(r, verified) });
  }
  if (!items.length) return undefined;
  items.sort((a, b) => ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage));
  const scoped = items.slice(0, 30);
  if (!deploy) return { kind: "milestone", items: scoped };
  const installed = input.self.version === target;
  const merged = scoped.every((i) => i.stage === "merged");
  return {
    kind: "deploy",
    target,
    items: scoped,
    release: installed
      ? { id: "release", title: "Installed on " + input.self.label, stage: "installed" }
      : {
          id: "release",
          title: "Release " + target,
          stage: "unknown",
          next: merged ? "Build and publish" : "Merge the remaining items",
        },
  };
}
