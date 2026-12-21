#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Standalone release driver.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { desktopAssets } from "./lib/fork-publication.ts";
import { serviceBuildKey, serviceHandoff } from "./lib/release-service-upgrade.ts";
import { checkInputs } from "./lib/release-command-transport.ts";
import { releaseBlocker } from "./lib/release-distribution-job.ts";
import { proofBytes, verifyProof } from "./lib/release-proof.ts";
import { releaseCapacity } from "./release-adapter-capacity.ts";
import type { Request, Reply, Scope } from "./release-job.ts";

type Message = { request: Request; method: string; args: unknown[] };

function write(path: string, data: unknown) {
  NodeFS.writeFileSync(path, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
}

// Override ambient and checkout-local keys even when a capability is disabled.
export function desktopBuildPins(scope: Scope) {
  const service = serviceBuildKey(scope);
  const ui = scope.supervisor?.uiPublicKey;
  if (ui !== undefined) {
    if (!/^-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(ui.trim()))
      throw Error("Expected a UI public key");
    const key = NodeCrypto.createPublicKey(ui);
    if (
      key.asymmetricKeyType !== "ed25519" ||
      !scope.independent ||
      key.equals(NodeCrypto.createPublicKey(scope.independent.publicKey)) ||
      (service && key.equals(NodeCrypto.createPublicKey(service)))
    )
      throw Error("Expected a dedicated UI verification key");
  }
  return {
    CPLANE_SERVICE_UPGRADE_PUBLIC_KEY: service,
    T3CODE_DESKTOP_UI_PUBLIC_KEY: ui?.trim() ?? "",
  };
}

// Invoke the build-only entry point, never the release job or publisher.
async function macBuild(request: Request, guard: () => void): Promise<Reply> {
  const { directory, scope } = request;
  if (HostProcessPlatform.defaultValue() !== "darwin") throw Error("Mac builder required");
  const started = performance.now();
  const build = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodePath.join(import.meta.dirname, "release-fork-desktop.ts"),
      "--skip-github",
      "--release-version",
      scope.version,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...desktopBuildPins(scope) },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 3500000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (build.status !== 0) throw Error("Desktop packaging failed");
  const times = [
    ...(build.stdout + build.stderr).matchAll(/\[desktop-artifact\] notary-ms=(\d+)/g),
  ];
  if (times.length !== 1) throw Error("Missing notarization timing");
  const notarizationMs = Number(times[0]![1]);
  const packagingMs = Math.round(performance.now() - started) - notarizationMs;
  const output = NodePath.join(directory, "artifacts");
  guard();
  NodeFS.mkdirSync(output, { mode: 0o700 });
  for (const asset of await desktopAssets("release", scope.version)) {
    guard();
    NodeFS.copyFileSync(
      NodePath.join("release", asset.name),
      NodePath.join(output, asset.name),
      NodeFS.constants.COPYFILE_EXCL,
    );
  }
  const assets = await desktopAssets(output, scope.version);
  const dmg = NodePath.join(output, assets.find((a) => a.name.endsWith(".dmg"))!.name);
  const zip = NodePath.join(output, assets.find((a) => a.name.endsWith(".zip"))!.name);
  const check = (command: string, args: string[]) => {
    guard();
    NodeChildProcess.execFileSync(command, args, { stdio: "ignore", timeout: 120000 });
  };
  check("/usr/bin/codesign", ["--verify", "--strict", dmg]);
  check("/usr/bin/xcrun", ["stapler", "validate", dmg]);
  const extracted = NodeFS.mkdtempSync(NodePath.join(directory, "verify-"));
  try {
    check("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    const apps = NodeFS.readdirSync(extracted).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) throw Error("Expected one signed app");
    check("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      NodePath.join(extracted, apps[0]!),
    ]);
  } finally {
    NodeFS.rmSync(extracted, { recursive: true });
  }
  return {
    status: "done",
    evidence: output,
    build: {
      commit: scope.commit,
      signed: true,
      notarized: true,
      stapled: true,
      packaged: true,
      assets,
      packagingMs,
      notarizationMs,
    },
  };
}

async function execute({ request, method, args }: Message) {
  const { scope, directory, phase, action, acquisition } = request;
  const config = scope.supervisor;
  const ops = config?.operations;
  if (
    !config ||
    !ops ||
    !scope.independent ||
    !NodePath.isAbsolute(ops.ledger) ||
    config.command !== import.meta.filename ||
    method !== process.argv[2]
  )
    throw Error("Invalid supervisor configuration");
  const blocked = releaseBlocker(request);
  const guard = () => {
    if (blocked()) throw Error("Release authority changed");
  };
  const cleanup =
    (method === "capacity" && action === "release") ||
    (method === "release" && args[2] === "pause");
  if (!cleanup) {
    guard();
    checkInputs(scope);
  }
  function invoke<T>(path: string | undefined, operation: string, data: unknown): T {
    if (!path || !config?.inputs.includes(path) || !NodePath.isAbsolute(path))
      throw Error("Unapproved helper");
    if (!cleanup) guard();
    const result = NodeChildProcess.spawnSync(path, [operation], {
      input: JSON.stringify({ request, method: operation, args: data }),
      encoding: "utf8",
      timeout: operation === "checks" || operation === "linux" ? 3500000 : 110000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.status !== 0) throw Error("Unconfirmed helper operation");
    return JSON.parse(result.stdout);
  }
  if (method === "capacity") {
    if (action !== "acquire" && action !== "release") throw Error("Invalid capacity action");
    return releaseCapacity(ops.ledger, async (estimate) => invoke(ops.sample, "sample", estimate))(
      request,
      {
        ...scope.peaks[phase],
        workload: phase === "verify" ? "release:verify-download" : "release:" + phase,
      },
    );
  }
  const db = new NodeSqlite.DatabaseSync(ops.ledger, { readOnly: true });
  try {
    if (
      !db
        .prepare("SELECT token FROM claims WHERE job=? AND phase=? AND token=? AND released=0")
        .get(directory, phase, acquisition)
    )
      throw Error("Missing active capacity claim");
  } finally {
    db.close();
  }
  if (method === "prepare" || method === "sign") {
    if (!["checks", "build", "prepareLinux"].includes(phase)) throw Error("Invalid preparation");
    const file = NodePath.join(directory, "supervisor-" + phase);
    const read = (suffix: string): Reply => JSON.parse(NodeFS.readFileSync(file + suffix, "utf8"));
    if (action === "inspect" && method === "prepare") {
      if (!NodeFS.existsSync(file + ".signed"))
        return { status: NodeFS.existsSync(file + ".intent") ? "uncertain" : "missing" };
      const receipt = read(".signed");
      verifyProof(request, receipt);
      return receipt;
    }
    if (action !== "run") throw Error("Invalid action");
    guard();
    if (method === "prepare") {
      write(file + ".intent", acquisition);
      const receipt =
        phase === "build"
          ? await macBuild(request, guard)
          : invoke<Reply>(
              phase === "checks" ? ops.checks : ops.linux,
              phase === "checks" ? "checks" : "linux",
              args,
            );
      checkInputs(scope);
      guard();
      if (receipt.status !== "done" || !receipt.evidence?.trim())
        throw Error("Incomplete preparation");
      write(file + ".prepared", receipt);
      return receipt;
    }
    const receipt = read(".prepared");
    const bytes = proofBytes(request, receipt).toString("base64");
    if (
      args[0] !== bytes ||
      JSON.parse(NodeFS.readFileSync(file + ".intent", "utf8")) !== acquisition
    )
      throw Error("Unrecognized signing request");
    write(file + ".signing", acquisition);
    receipt.signature = invoke<string>(ops.signer, "sign", [bytes]);
    verifyProof(request, receipt);
    write(file + ".signed", receipt);
    return receipt.signature;
  }
  const host = args[0];
  if (
    typeof host !== "string" ||
    !scope.destinations.includes(host) ||
    !["distribute", "install"].includes(phase) ||
    ![
      "connect",
      "notify",
      "held",
      "acquire",
      "release",
      "released",
      "status",
      "drain",
      "stop",
      "snapshot",
      "verifyBackup",
      "replace",
      "launch",
      "session",
    ].includes(method)
  )
    throw Error("Invalid host operation");
  const endpoint = ops.hosts[host];
  if (
    ["stop", "snapshot", "replace", "launch", "acquire", "drain"].includes(method) ||
    (method === "release" && !cleanup)
  ) {
    if (phase !== "install" || invoke(endpoint, "held", args.slice(0, 2)) !== false)
      throw Error("Host operation blocked");
  }
  if (
    (method === "stop" && args[2] !== scope.version) ||
    (method === "launch" && args[2] === scope.version)
  ) {
    serviceHandoff(
      scope,
      directory,
      host,
      () => invoke(endpoint, "serviceStatus", args.slice(0, 2)),
      () => {
        if (invoke(endpoint, "held", args.slice(0, 2)) !== false)
          throw Error("Host operation blocked");
        guard();
      },
      method === "launch",
    );
  }
  const policy = config.serviceUpgrade;
  if (method === "session" && policy && Object.hasOwn(policy.hosts, host)) {
    const session = invoke<Record<string, unknown>>(endpoint, method, args);
    const target = policy.hosts[host]!;
    // Keep the observed queue even on an unsuccessful upgrade. Recovery must
    // never turn an already delivered command back into pending work.
    const observed = invoke<{ running: string | null }>(endpoint, "status", args);
    const next = session.shellVersion === scope.version;
    if (
      observed.running !== session.shellVersion ||
      (!next && session.shellVersion !== scope.hosts?.find((h) => h.host === host)?.installed) ||
      session.serviceAppId !== target.appId ||
      session.serviceVersion !== (next ? scope.version : target.from) ||
      typeof session.serviceGeneration !== "string" ||
      !session.serviceGeneration.trim() ||
      (next && session.serviceGeneration === target.generation)
    )
      return { ...session, reconnected: false };
    return session;
  }
  return invoke(endpoint, method, args);
}

if (import.meta.main) {
  const result = await execute(JSON.parse(NodeFS.readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify(result));
}
