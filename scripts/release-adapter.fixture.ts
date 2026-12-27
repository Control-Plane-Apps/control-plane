// @effect-diagnostics nodeBuiltinImport:off - Temporary synthetic profiles.
import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { releaseCapacity } from "./release-adapter-capacity.ts";
import type { Transport } from "./release-adapter.ts";
import { proofBytes } from "./lib/release-proof.ts";
import { desktopAssets } from "./lib/fork-publication.ts";
import type { Reply, Request } from "./release-job.ts";
export default function fixture({ directory: root, scope, phase }: Request): Transport {
  const at = (file: string) => NodePath.join(root, file);
  const exists = (file: string) => NodeFS.existsSync(at(file));
  if (scope.approval !== "synthetic" || !exists("fixture")) throw Error("Synthetic profiles only");
  const revoke = () =>
    NodeFS.writeFileSync(at("scope.json"), JSON.stringify({ ...scope, approval: "withdrawn" }));
  return {
    capacity: releaseCapacity(at("claims.sqlite"), async ({ workload }) => {
      NodeFS.appendFileSync(at("workloads"), phase + "=" + workload + "\n");
      return {
        sampledAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        expiresAt: DateTime.toEpochMillis(DateTime.nowUnsafe()) + 5000,
        state: exists("pressure") ? "hold" : "admit",
        available: {
          bytes: workload === "release:upload" ? 2 ** 30 : 6 * 2 ** 30,
          millicores: 2000,
        },
        reason: "pressure",
      };
    }),
    async prepare({ action, phase }, groups) {
      if (action === "inspect") return { status: "missing" };
      const sign = (receipt: Reply) => {
        if (!scope.independent) return receipt;
        const signature = NodeCrypto.sign(
          null,
          proofBytes({ scope, phase }, receipt),
          NodeFS.readFileSync(at("fixture.pem")),
        );
        if (exists(phase + ".tamper")) signature.fill(0);
        return { ...receipt, signature: signature.toString("base64") };
      };
      const done = { status: "done", evidence: phase } as const;
      if (phase === "checks")
        return sign({
          ...done,
          checks: {
            testedTree: scope.testedTree,
            base: scope.base,
            accepted: true,
            tests: "ok",
            lint: "ok",
            comparison: "ok",
            typecheck: "ok",
          },
        });
      if (phase === "build")
        return sign({
          ...done,
          build: {
            signed: true,
            packaged: true,
            notarized: true,
            commit: scope.commit,
            stapled: true,
            packagingMs: 11,
            notarizationMs: 7,
            assets: await desktopAssets(at("artifacts"), scope.version),
          },
        });
      NodeFS.mkdirSync(at("linux"));
      return sign({
        ...done,
        linuxAssets: groups.map(({ hosts }, i) => {
          const name = "package" + i;
          NodeFS.writeFileSync(at("linux/" + name), name);
          return {
            name,
            commit: scope.commit,
            hosts,
            size: name.length,
            sha512: NodeCrypto.createHash("sha512").update(name).digest("base64"),
          };
        }),
      });
    },
    async notify({ host }) {
      NodeFS.appendFileSync(at("notifications"), host + "\n");
      if (exists(host + ".offline")) throw Error("Lost notification");
    },
    async connect({ host, installed: old }) {
      if (exists(host + ".offline")) return undefined;
      const directory = at(host);
      const file = at(host + "/version");
      let installed = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : old;
      const stopped = at(host + "/stopped");
      const fence = at(host + "/fence");
      const released = at(host + "/released");
      let running: string | null = NodeFS.existsSync(stopped) ? null : installed;
      const queue = { queued: ["a", "b", "c"], delivered: [] };
      return {
        directory,
        reversible: true,
        held: () => false,
        acquire: async (attempt, mode) => {
          // Process death closes the SQLite lock but retains the exact delivery fence.
          const lock = new NodeSqlite.DatabaseSync(at(host + "/owner.sqlite"));
          try {
            lock.exec("BEGIN EXCLUSIVE");
            if (mode === "recover") {
              if (!NodeFS.existsSync(fence) || NodeFS.readFileSync(fence, "utf8") !== attempt) {
                lock.close();
                return undefined;
              }
            } else NodeFS.writeFileSync(fence, attempt, { flag: "wx" });
          } catch (error) {
            lock.close();
            throw error;
          }
          return async (delivery) => {
            try {
              if (delivery === "pause") return;
              if (exists(host + ".crashBeforeRelease")) process.exit(17);
              if (NodeFS.readFileSync(fence, "utf8") !== attempt || exists(host + ".paused"))
                throw Error("Delivery paused");
              NodeFS.writeFileSync(released, attempt);
              NodeFS.unlinkSync(fence);
              if (exists(host + ".lostRelease")) throw Error("Lost release reply");
            } finally {
              lock.close();
            }
          };
        },
        released: async (attempt) =>
          !NodeFS.existsSync(fence) && NodeFS.readFileSync(released, "utf8") === attempt,
        status: async () => ({
          host,
          installed,
          running,
          physicalHealthy: true,
          recoveryReachable: true,
          nativeUpdate: false,
        }),
        drain: async () => ({
          ...queue,
          complete: true,
          active: Number(exists(host + ".busy")),
          pendingSends: 0,
          approvals: 0,
          inFlight: 0,
        }),
        stop: async () => {
          running = null;
          NodeFS.writeFileSync(stopped, "");
          if (exists(host + ".crashAfterStop")) process.exit(17);
        },
        snapshot: async () => ({ profile: at("fixture"), previous: at("fixture") }),
        verifyBackup: async () => {
          if (exists(host + ".revokeBeforeReplace")) revoke();
          return true;
        },
        replace: async (_, next) => {
          installed = next;
          NodeFS.writeFileSync(file, next);
          NodeFS.appendFileSync(at("switches"), host + " " + next + "\n");
          if (exists(host + ".crashAfterReplace") && next !== old) process.exit(17);
        },
        launch: async (version) => {
          running = version;
          NodeFS.unlinkSync(stopped);
          NodeFS.appendFileSync(at("launches"), host + " " + version + "\n");
          if (exists(host + ".crashAfterLaunch")) process.exit(17);
          if (exists(host + ".revokeAfterLaunch")) revoke();
        },
        session: async () => ({
          ...queue,
          signedIn: true,
          workspaceUsable: installed === old || !exists(host + ".fail"),
          reconnected: true,
          agentRoundTrip: true,
          manualReloads: 0,
        }),
      };
    },
  };
}
