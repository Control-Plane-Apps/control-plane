#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - External release supervisor.
// Set Scope.transport to an absolute trusted module exporting a default (request: Request) => Transport.
// Host paths must be accessible to this supervisor even while the app is stopped.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { Request, Reply } from "./release-job.ts";
import type { Asset } from "./lib/fork-publication.ts";
import { distributionJob, releaseBlocker } from "./lib/release-distribution-job.ts";
import {
  planBuilds,
  stageAsset,
  type BuildTarget,
  type Destination,
} from "./lib/release-distribution.ts";
import { releaseInstaller, type InstallerHost } from "./lib/release-installer.ts";

export interface Host extends BuildTarget {
  role: Destination["role"];
  installed: string;
}
export interface LinuxAsset extends Asset {
  commit: string;
  hosts: string[];
}

type Endpoint = Omit<InstallerHost, "commit" | "stagedPackage">;
export interface Transport {
  // The shared controller must atomically reserve by acquisition, compare and
  // delete that exact token on release, and acknowledge absent tokens safely.
  capacity(
    request: Request,
    estimate: { workload: string; bytes: number; millicores: number },
  ): Promise<Reply & { acquisition: string }>;
  // For independent releases, verify inputsSha256 against actual build inputs
  // before reuse and sign proofBytes only after validating the final outputs.
  // Inspect by stable job and phase, independent of transient capacity ownership.
  prepare(request: Request, groups: ReturnType<typeof planBuilds>): Promise<Reply>;
  notify(host: Host, version: string): Promise<void>;
  connect(host: Host): Promise<Endpoint | undefined>;
}

function linuxAsset(
  host: Host,
  assets: LinuxAsset[],
  groups: ReturnType<typeof planBuilds>,
  commit: string,
) {
  const group = groups.find((g) => g.hosts.includes(host.host));
  const matches = assets.filter((a) => a.hosts.includes(host.host));
  const asset = matches[0];
  if (
    !group ||
    !asset ||
    matches.length !== 1 ||
    asset.commit !== commit ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    Buffer.from(asset.sha512, "base64").length !== 64 ||
    Buffer.from(asset.sha512, "base64").toString("base64") !== asset.sha512 ||
    asset.hosts.length !== group.hosts.length ||
    !group.hosts.every((h) => asset.hosts.includes(h)) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(asset.name)
  )
    throw Error("Invalid Linux build receipt");
  return asset;
}

export async function adapt(request: Request, transport: Transport): Promise<Reply> {
  const { scope, phase, action, directory, acquisition } = request;
  if (!acquisition?.trim()) throw Error("Missing capacity token");
  const blocker = releaseBlocker(request);
  const reason = action === "release" ? undefined : blocker();
  if (reason) return { status: "waiting", reason };
  if (action === "acquire" || action === "release") {
    const receipt = await transport.capacity(request, {
      workload: phase === "verify" ? "release:verify-download" : "release:" + phase,
      bytes: request.incrementalBytes,
      millicores: scope.peaks[phase].millicores,
    });
    if (receipt.acquisition !== acquisition) throw Error("Wrong capacity token");
    return receipt;
  }
  const hosts = scope.hosts ?? [];
  const groups = planBuilds(hosts.filter((h) => h.role === "office"));
  if (
    hosts.length !== scope.destinations.length ||
    new Set(hosts.map((h) => h.host)).size !== hosts.length ||
    hosts.some(
      (h) =>
        !scope.destinations.includes(h.host) ||
        !h.installed.trim() ||
        (h.role === "office"
          ? h.platform !== "linux"
          : !["mini", "macbook"].includes(h.role) || h.platform !== "darwin"),
    ) ||
    Boolean(groups.length) !== scope.linux
  )
    throw Error("Invalid release host map");
  if (scope.independent) {
    const macs = planBuilds(hosts.filter((h) => h.role !== "office"));
    if (macs.length !== 1 || macs[0]?.profile.arch !== "arm64")
      throw Error("Incompatible hosts for shared arm64 desktop package");
  }
  if (["checks", "build", "prepareLinux"].includes(phase)) {
    const reply = await transport.prepare(request, groups);
    if (phase === "prepareLinux" && reply.status === "done") {
      const assets = reply.linuxAssets ?? [];
      if (
        assets.length !== groups.length ||
        new Set(assets.map((a) => a.name)).size !== groups.length
      )
        throw Error("Missing Linux packages");
      for (const h of hosts) if (h.role === "office") linuxAsset(h, assets, groups, scope.commit);
    }
    return reply;
  }
  const published: Asset[] = JSON.parse(request.assets ?? "[]");
  const linux: Reply = JSON.parse(request.linuxReceipt ?? "{}");
  const files = new Map(
    hosts.map((h) => {
      const asset =
        h.role === "office"
          ? linuxAsset(h, linux.linuxAssets ?? [], groups, scope.commit)
          : published.find((a) => a.name.endsWith(".zip"));
      if (!asset) throw Error("Missing verified desktop package");
      return [h.host, { h, asset }] as const;
    }),
  );
  const targets = hosts.map(({ host, role, installed }) => ({
    host,
    role,
    installed,
    target: scope.version,
    sha512: files.get(host)!.asset.sha512,
  }));
  async function installer(t: Destination) {
    const endpoint = await transport.connect(files.get(t.host)!.h);
    if (!endpoint) return undefined;
    const stagedPackage = NodePath.join(
      endpoint.directory,
      "packages",
      Buffer.from(t.sha512, "base64").toString("hex"),
    );
    return releaseInstaller({
      ...endpoint,
      commit: scope.commit,
      stagedPackage,
      held: () => Boolean(blocker()) || endpoint.held(),
    });
  }
  return distributionJob(request, targets, {
    notify: (t) => transport.notify(files.get(t.host)!.h, t.target),
    async stage(t, verified) {
      const { h, asset } = files.get(t.host)!;
      const endpoint = await transport.connect(h);
      if (!endpoint) return { state: "offline", blocker: "Host unavailable" };
      if (blocker() || endpoint.held())
        return { state: "offline", blocker: "Staging stopped or held" };
      const source = NodePath.join(
        t.role === "office" ? NodePath.join(directory, "linux") : verified,
        asset.name,
      );
      const evidence = await stageAsset(NodePath.join(endpoint.directory, "packages"), asset, () =>
        NodeFS.createReadStream(source),
      );
      return { state: "staged", evidence };
    },
    async inspect(t) {
      return (await installer(t))?.inspect(t);
    },
    async activate(t) {
      const driver = await installer(t);
      if (!driver) return { state: "offline", blocker: "Host unavailable", evidence: t.host };
      return driver.activate(t);
    },
  });
}
if (import.meta.main) {
  const request: Request = JSON.parse(NodeFS.readFileSync(0, "utf8"));
  const file = request.scope.transport;
  if (file && (!NodePath.isAbsolute(file) || request.scope.supervisor))
    throw Error("Ambiguous transport");
  const transport: Transport = file
    ? (await import(NodeURL.pathToFileURL(file).href)).default(request)
    : (await import("./lib/release-command-transport.ts")).commandTransport(request);
  process.stdout.write(JSON.stringify(await adapt(request, transport)));
}
