#!/usr/bin/env node
// Put a Scope in scope.json under ~/.control-plane-releases/Control-Plane-Apps/control-plane/VERSION.
// Run from the approved checkout with node scripts/release-job.ts run DIRECTORY.
// Capacity and deferred host waits resume automatically. Rerun after a restart.
// Pause or stop from another process. Remove HOLD to resume a pause. Stop is terminal.
// The trusted adapter runs checks and the signed build (with --skip-github),
// places verified files in DIRECTORY/artifacts and owns host-specific actions.
// Never return secrets in receipts. The journal persists them outside Electron.
// @effect-diagnostics nodeBuiltinImport:off - External job runner, independent of Electron.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import {
  desktopAssets,
  github,
  publish,
  type Journal,
  type Publication,
} from "./lib/fork-publication.ts";
import { withJournal } from "./lib/release-journal.ts";
import { FORK_GITHUB_REPOSITORY } from "./lib/fork-identity.ts";

const phases = [
  "checks",
  "build",
  "prepareLinux",
  "upload",
  "verify",
  "distribute",
  "install",
] as const;
type Phase = (typeof phases)[number];
export interface Scope {
  approval: string;
  version: string;
  commit: string;
  testedTree: string;
  base: string;
  destinations: string[];
  recovery: string;
  notes: string;
  adapter: string;
  transport?: string;
  hosts?: import("./release-adapter.ts").Host[];
  linux: boolean;
  peaks: Record<Phase, { bytes: number; millicores: number }>;
}
export interface Reply {
  checks?: {
    accepted: boolean;
    testedTree: string;
    base: string;
    tests: string;
    lint: string;
    typecheck: string;
    comparison: string;
  };
  build?: { commit: string; signed: boolean; notarized: boolean; packaged: boolean };
  healthy?: string[];
  linuxAssets?: import("./release-adapter.ts").LinuxAsset[];
  status: "done" | "missing" | "waiting" | "uncertain";
  disposition?: "deferred-host";
  reason?: string;
  pendingBytes?: number;
  availableBytes?: number;
  evidence?: string;
}
// Adapter stdin and stdout are one Request and Reply. Use (directory, phase, acquisition)
// as the idempotency key, including for release after a lost acquire reply.
// Inspect must reconcile previous intents and return missing only on proven
// absence. Host actions must check STOP and HOLD between individual switches.
export interface Request {
  scope: Scope;
  directory: string;
  phase: Phase;
  action: "acquire" | "release" | "inspect" | "run";
  verifiedPublic?: string | undefined;
  acquisition: string;
  assets?: string | undefined;
  linuxReceipt?: string | undefined;
  residentBytes: number;
  incrementalBytes: number;
}
type Adapter = (request: Request) => Promise<Reply>;

const execute: Adapter = (request) =>
  new Promise((resolveReply, reject) => {
    const child = NodeChildProcess.spawn(request.scope.adapter, [], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let result = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      result += chunk;
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(request));
    child.on("close", (code) => {
      if (code !== 0) return reject(Error("Release adapter failed"));
      try {
        resolveReply(JSON.parse(result));
      } catch {
        reject(Error("Invalid release receipt"));
      }
    });
  });

export function verifySource(scope: Scope) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== scope.commit || git("status", "--porcelain"))
    throw Error("Expected clean approved commit");
  git("merge-base", "--is-ancestor", scope.base, scope.commit);
  if (git("cat-file", "-t", scope.testedTree) !== "tree") throw Error("Expected tested tree");
  const paths = git("diff", "--name-only", scope.testedTree, scope.commit)
    .split("\n")
    .filter(Boolean);
  const packages = [
    "apps/server/package.json",
    "apps/desktop/package.json",
    "apps/web/package.json",
    "packages/contracts/package.json",
  ];
  if (paths.some((path) => !packages.includes(path))) throw Error("Untested merge changes");
  for (const path of packages) {
    const before = JSON.parse(git("show", scope.testedTree + ":" + path));
    const after = JSON.parse(git("show", scope.commit + ":" + path));
    if (!NodeUtil.isDeepStrictEqual({ ...before, version: scope.version }, after))
      throw Error("Unexpected package changes: " + path);
  }
}

class ReleaseWait extends Error {}

async function waitForRelease(reason: string) {
  console.error("Release waiting", reason);
  await NodeTimersPromises.setTimeout(5000);
}

export async function runJob(
  directory: string,
  adapter: Adapter = execute,
  remote = github(FORK_GITHUB_REPOSITORY),
  checkSource = verifySource,
  wait?: (reason: string) => Promise<void>,
) {
  const file = NodePath.join(directory, "scope.json");
  const raw = NodeFS.readFileSync(file, "utf8");
  const scope: Scope = JSON.parse(raw);
  if (
    !Array.isArray(scope.destinations) ||
    typeof scope.notes !== "string" ||
    ![scope.approval, scope.recovery, ...scope.destinations].every(
      (s) => typeof s === "string" && s.trim(),
    ) ||
    !scope.destinations.length ||
    new Set(scope.destinations).size !== scope.destinations.length ||
    ![scope.commit, scope.testedTree, scope.base].every((v) => /^[a-f0-9]{40}$/.test(v)) ||
    !/^\d+\.\d+\.\d+$/.test(scope.version) ||
    !NodePath.isAbsolute(scope.adapter) ||
    typeof scope.linux !== "boolean" ||
    !phases.every((key) =>
      [scope.peaks[key].bytes, scope.peaks[key].millicores].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      ),
    )
  )
    throw Error("Incomplete release scope");
  await withJournal(
    directory,
    raw,
    async (j) => {
      const request = (phase: Phase, action: Request["action"]) => {
        // The parallel Linux build cannot claim the desktop runner's resident memory.
        const residentBytes = phase === "prepareLinux" ? 0 : process.memoryUsage().rss;
        const acquisition = j.get("acquisition:" + phase);
        if (!acquisition) throw Error("Cannot reconcile unscoped capacity claim");
        return adapter({
          acquisition,
          assets: j.get("assets"),
          linuxReceipt: j.get("receipt:prepareLinux"),
          phase,
          action,
          directory,
          scope,
          verifiedPublic: j.get("verifiedPublic"),
          residentBytes,
          incrementalBytes: Math.max(0, scope.peaks[phase].bytes - residentBytes),
        });
      };
      const release = async (phase: Phase) => {
        j.save("lease:" + phase, "releasing");
        const reply = await request(phase, "release");
        if (reply.status !== "done") throw Error("Capacity release unconfirmed for " + phase);
        j.save("lease:" + phase, "released");
      };
      for (const phase of phases) {
        const previous = j.get("lease:" + phase);
        if (previous && previous !== "released") await release(phase);
      }
      const phaseRun = async (phase: Phase, action?: () => Promise<void>) => {
        if (j.get(phase) === "done") return;
        j.guard();
        j.save("acquisition:" + phase, NodeCrypto.randomUUID());
        j.save("lease:" + phase, "acquiring");
        try {
          const reply = await request(phase, "acquire");
          j.save("capacity:" + phase, JSON.stringify({ estimate: scope.peaks[phase], ...reply }));
          if (reply.status !== "done") {
            const details = JSON.stringify({ phase, estimate: scope.peaks[phase], ...reply });
            if (reply.status === "waiting") throw new ReleaseWait(details);
            throw Error(details);
          }
          j.guard();
          if (action) {
            j.save(phase, "intent");
            await action();
          } else {
            let receipt = await request(phase, "inspect");
            if (receipt.status === "missing") {
              j.guard();
              j.save(phase, "intent");
              receipt = await request(phase, "run");
            }
            j.save("receipt:" + phase, JSON.stringify(receipt));
            if (
              phase === "install" &&
              receipt.status === "waiting" &&
              receipt.disposition === "deferred-host"
            )
              throw new ReleaseWait(JSON.stringify({ phase, ...receipt }));
            if (receipt.status !== "done" || !receipt.evidence?.trim())
              throw Error(receipt.reason || "Unconfirmed " + phase);
            if (phase === "checks") {
              const proof = receipt.checks;
              if (
                !proof ||
                proof.accepted !== true ||
                proof.testedTree !== scope.testedTree ||
                proof.base !== scope.base ||
                ![proof.tests, proof.lint, proof.typecheck, proof.comparison].every(
                  (value) => typeof value === "string" && value.trim(),
                )
              )
                throw Error("Missing exact-tree checks or baseline comparison");
            }
            if (phase === "build") {
              const proof = receipt.build;
              if (
                !proof ||
                proof.commit !== scope.commit ||
                proof.signed !== true ||
                proof.notarized !== true ||
                proof.packaged !== true
              )
                throw Error("Missing signed, notarized package verification");
            }
            if (
              phase === "install" &&
              (!Array.isArray(receipt.healthy) ||
                !NodeUtil.isDeepStrictEqual(
                  [...receipt.healthy].sort(),
                  [...scope.destinations].sort(),
                ))
            )
              throw Error("Unverified installation destinations");
          }
          j.save(phase, "done");
        } finally {
          await release(phase);
        }
      };
      j.guard();
      if (j.get("install") === "done") return;
      checkSource(scope);
      // Keep the writer lock while sleeping, but never a capacity lease. Only
      // capacity and explicit host deferrals are retryable. An uncertain sibling takes precedence.
      const advance = async (...batch: (() => Promise<void>)[]) => {
        for (;;) {
          const results = await Promise.allSettled(batch.map((run) => run()));
          let pending: ReleaseWait | undefined;
          for (const result of results) {
            if (result.status === "fulfilled") continue;
            if (!(result.reason instanceof ReleaseWait)) throw result.reason;
            pending = result.reason;
          }
          if (!pending) return;
          j.guard();
          if (!wait) throw pending;
          await wait(pending.message);
          j.guard();
          checkSource(scope);
        }
      };
      await advance(() => phaseRun("checks"));
      checkSource(scope);
      await advance(
        () => phaseRun("build"),
        ...(scope.linux ? [() => phaseRun("prepareLinux")] : []),
      );
      const publication = async (journal: Journal, verifyOnly: boolean) => {
        checkSource(scope);
        const output = NodePath.join(directory, "artifacts");
        const assets = await desktopAssets(output, scope.version);
        if (journal.get("assets") && journal.get("assets") !== JSON.stringify(assets))
          throw Error("Build assets changed");
        journal.save("assets", JSON.stringify(assets));
        const p: Publication = {
          ...scope,
          directory: output,
          downloads: NodePath.join(directory, "downloads"),
          assets,
        };
        await publish(p, journal, remote, verifyOnly);
      };
      await advance(() => phaseRun("upload", () => publication(j, false)));
      await advance(() => phaseRun("verify", () => publication(j, true)));
      await advance(() => phaseRun("distribute"));
      await advance(() => phaseRun("install"));
    },
    file,
  );
}

if (import.meta.main) {
  const [, , command, path] = process.argv;
  if (!path || !["run", "pause", "stop"].includes(command ?? ""))
    throw Error("Usage: node scripts/release-job.ts run|pause|stop JOB_DIRECTORY");
  const directory = NodePath.resolve(path);
  if (command === "run") {
    const scope: Scope = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "scope.json"), "utf8"),
    );
    if (
      !/^\d+\.\d+\.\d+$/.test(scope.version) ||
      directory !==
        NodePath.join(
          NodeOS.homedir(),
          ".control-plane-releases",
          FORK_GITHUB_REPOSITORY,
          scope.version,
        )
    )
      throw Error(
        "Use the shared publication directory under ~/.control-plane-releases/Control-Plane-Apps/control-plane/VERSION",
      );
    await runJob(directory, execute, github(FORK_GITHUB_REPOSITORY), verifySource, waitForRelease);
  } else
    NodeFS.writeFileSync(NodePath.join(directory, command === "stop" ? "STOP" : "HOLD"), command!, {
      flush: true,
    });
}
