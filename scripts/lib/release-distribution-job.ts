// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  distributeRelease,
  type Destination,
  type DistributionOptions,
  type DistributionRow,
} from "./release-distribution.ts";

// Structural subset of release-job's external adapter protocol.
interface JobRequest {
  directory: string;
  scope: { commit: string; version: string; destinations: string[] };
  verifiedPublic?: string | undefined;
  phase: string;
  action: string;
}

type JobReply =
  | { status: "done"; evidence: string; healthy: string[] }
  | { status: "waiting" | "uncertain" | "missing"; reason: string };

type HostReceipt = {
  host: string;
  commit: string;
  sha512: string;
  evidence: string;
} & (
  | { state: "healthy"; installed: string }
  | { state: "not-started" }
  | { state: "rolled-back"; blocker: string }
);

interface HostActions extends Pick<DistributionOptions, "notify" | "activate"> {
  stage: (target: Destination, verifiedPublic: string) => ReturnType<DistributionOptions["stage"]>;
  // Return not-started only on positive proof that no switch ran or is in flight.
  inspect: (target: Destination) => Promise<HostReceipt | undefined>;
}

// The parent holds the release job lock across the entire adapter invocation.
export async function distributionJob(
  request: JobRequest,
  targets: readonly Destination[],
  actions: HostActions,
): Promise<JobReply> {
  const { scope, phase, action, directory, verifiedPublic } = request;
  if (!["distribute", "install"].includes(phase) || !["inspect", "run"].includes(action))
    throw Error("Unsupported distribution request");
  const ids = new Set(scope.destinations);
  if (
    !verifiedPublic ||
    !scope.commit ||
    !ids.size ||
    ids.size !== scope.destinations.length ||
    targets.length !== ids.size ||
    targets.some((t) => !ids.has(t.host) || t.target !== scope.version)
  )
    throw Error("Distribution outside verified scope");
  const evidence = NodePath.join(directory, "distribution.json");
  const stopped = () =>
    ["STOP", "HOLD"].some((name) => NodeFS.existsSync(NodePath.join(directory, name)));
  const rows = new Map<string, DistributionRow>();
  if (NodeFS.existsSync(evidence)) {
    const saved: { commit: string; rows: DistributionRow[] } = JSON.parse(
      NodeFS.readFileSync(evidence, "utf8"),
    );
    if (saved.commit !== scope.commit) throw Error("Distribution revision changed");
    for (const row of saved.rows) {
      if (rows.has(row.host)) throw Error("Duplicate distribution receipt");
      rows.set(row.host, row);
    }
  }
  function checkpoint(row: DistributionRow) {
    rows.set(row.host, row);
    const temp = evidence + ".tmp";
    NodeFS.writeFileSync(temp, JSON.stringify({ commit: scope.commit, rows: [...rows.values()] }), {
      mode: 0o600,
      flush: true,
    });
    NodeFS.renameSync(temp, evidence);
  }
  const options = {
    targets,
    stopped,
    checkpoint: async (row: DistributionRow) => checkpoint(row),
    notify: actions.notify,
    activate: actions.activate,
    stage: (target: Destination) => actions.stage(target, verifiedPublic),
  };
  const current = await distributeRelease({
    ...options,
    mode: "inspect",
    previous: [...rows.values()],
  });
  if (
    phase === "install" &&
    current.some(
      (row) =>
        ![
          "staged",
          "offline",
          "waiting",
          "switching",
          "uncertain",
          "healthy",
          "rolled-back",
          "failed",
        ].includes(row.state),
    )
  ) {
    return { status: "uncertain", reason: "Incomplete distribution receipts before installation" };
  }
  if (stopped()) return { status: "waiting", reason: "Release stopped or held" };
  for (const row of current) {
    if (row.state !== "switching" && row.state !== "uncertain") continue;
    if (action !== "inspect")
      return { status: "uncertain", reason: row.host + " requires inspection" };
    if (stopped()) return { status: "waiting", reason: "Release stopped or held" };
    const receipt = await actions.inspect(row).catch(() => undefined);
    if (
      !receipt ||
      receipt.host !== row.host ||
      receipt.commit !== scope.commit ||
      receipt.sha512 !== row.sha512 ||
      !receipt.evidence.trim()
    )
      return { status: "uncertain", reason: row.host + " has no matching switch receipt" };
    if (receipt.state === "healthy" && receipt.installed === row.target)
      checkpoint({
        ...row,
        state: "healthy",
        installed: receipt.installed,
        lastCheck: Date.now(),
        evidence: receipt.evidence,
        blocker: "",
        next: "done",
      });
    else if (receipt.state === "not-started")
      checkpoint({
        ...row,
        state: "staged",
        evidence: receipt.evidence,
        blocker: "",
        next: "activate",
      });
    else if (receipt.state === "rolled-back")
      checkpoint({
        ...row,
        state: "rolled-back",
        evidence: receipt.evidence,
        blocker: receipt.blocker,
        next: "review recovery",
      });
    else return { status: "uncertain", reason: row.host + " has an invalid installation receipt" };
  }
  const result = await distributeRelease({
    ...options,
    previous: [...rows.values()],
    mode: action === "inspect" ? "inspect" : phase === "distribute" ? "stage" : "install",
  });
  const unresolved = result.find((row) =>
    ["uncertain", "switching", "failed", "rolled-back"].includes(row.state),
  );
  if (unresolved)
    return {
      status: "uncertain",
      reason: unresolved.host + " " + (unresolved.blocker || unresolved.state),
    };
  const healthy = result.filter((row) => row.state === "healthy").map((row) => row.host);
  // Offline destinations remain open in install. They must not prevent other hosts from switching.
  if (
    healthy.length === targets.length ||
    (phase === "distribute" &&
      result.every((row) => ["staged", "offline", "healthy", "waiting"].includes(row.state)))
  )
    return { status: "done", healthy, evidence };
  if (stopped()) return { status: "waiting", reason: "Release stopped or held" };
  if (action === "inspect")
    return { status: "missing", reason: "Outstanding staged or deferred destinations" };
  return {
    status: "waiting",
    reason: result
      .filter((row) => row.state !== "healthy")
      .map((row) => row.host + " " + (row.blocker || row.state))
      .join(", "),
  };
}
