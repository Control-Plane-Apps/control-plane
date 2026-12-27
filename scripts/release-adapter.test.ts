// @effect-diagnostics nodeBuiltinImport:off - Disposable release fixtures.
import * as DateTime from "effect/DateTime";
import { it, expect } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import { runJob } from "./release-job.ts";
import { forkDesktopReleaseAssetNames } from "./fork-desktop-version.ts";
import { type github } from "./lib/fork-publication.ts";
import { releaseCapacity } from "./release-adapter-capacity.ts";
import type { Request, Scope } from "./release-job.ts";

const version = "0.0.126";
const commit = "a".repeat(40);
const names = forkDesktopReleaseAssetNames(version);
function fixture(losePromotion = true, independent = false) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-test-"));
  const output = NodePath.join(directory, "artifacts");
  NodeFS.mkdirSync(output);
  const peaks = Object.fromEntries(
    ["checks", "build", "prepareLinux", "upload", "verify", "distribute", "install"].map((key) => [
      key,
      { bytes: 2 ** 30, millicores: 500 },
    ]),
  );
  peaks.build!.bytes = Math.ceil(3.26 * 2 ** 30);
  const hosts = (["mini", "office", "office", "macbook"] as const).map((role, i) => ({
    host: "host" + i,
    installed: "0.0.125",
    role,
    platform: role === "office" ? ("linux" as const) : ("darwin" as const),
    arch: "arm64",
    runtime: "24",
    nativeModules: "abi",
    systemLibraries: "v1",
  }));
  const scope: Scope = {
    approval: "synthetic",
    notes: "test",
    commit,
    version,
    base: commit,
    testedTree: commit,
    linux: true,
    adapter: NodePath.join(import.meta.dirname, "release-adapter.ts"),
    transport: NodePath.join(import.meta.dirname, "release-adapter.fixture.ts"),
    hosts,
    destinations: hosts.map((h) => h.host),
    recovery: "restore",
    peaks: peaks as Scope["peaks"],
  };
  if (independent) {
    const keys = NodeCrypto.generateKeyPairSync("ed25519");
    scope.independent = {
      publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      approvedAtMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
      inputsSha256: NodeCrypto.createHash("sha256").update("fixture").digest("hex"),
    };
    NodeFS.writeFileSync(
      NodePath.join(directory, "fixture.pem"),
      keys.privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
  }
  const file = NodePath.join(directory, "scope.json");
  NodeFS.writeFileSync(file, JSON.stringify(scope));
  const entries = names
    .slice(0, 2)
    .map(
      (name) =>
        "  - url: " +
        name +
        "\n    size: " +
        name.length +
        "\n    sha512: " +
        NodeCrypto.createHash("sha512").update(name).digest("base64"),
    );
  for (const name of names) NodeFS.writeFileSync(NodePath.join(output, name), name);
  NodeFS.writeFileSync(
    NodePath.join(output, "latest-mac.yml"),
    ["version: " + version, "releaseDate: today", "files:", ...entries].join("\n"),
  );
  const at = (name: string) => NodePath.join(directory, name);
  const mark = (name: string) => NodeFS.writeFileSync(at(name), "synthetic");
  const clear = (name: string) => NodeFS.unlinkSync(at(name));
  mark("fixture");
  const assets: { name: string; size: number }[] = [];
  let created = false;
  let promotions = 0;
  const remote: ReturnType<typeof github> = {
    inspect: () =>
      created
        ? {
            id: "R",
            isDraft: !promotions,
            isPrerelease: false,
            targetCommitish: commit,
            tagName: version,
            assets,
          }
        : undefined,
    create: () => {
      created = true;
    },
    tag: () => (promotions ? commit : ""),
    upload: (p, name) => {
      assets.push({ name, size: p.assets.find((a) => a.name === name)!.size });
    },
    promote: () => {
      promotions++;
      if (losePromotion) throw Error("lost response");
    },
    download: (_, dest) => {
      for (const name of names)
        NodeFS.copyFileSync(NodePath.join(output, name), NodePath.join(dest, name));
    },
  };
  return {
    directory,
    scope,
    at,
    mark,
    clear,
    run: (wait?: (reason: string) => Promise<void>) =>
      runJob(directory, undefined, remote, () => {}, wait),
    promotions: () => promotions,
    switches: () => NodeFS.readFileSync(at("switches"), "utf8").trim().split("\n"),
    [Symbol.dispose]() {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
}
it("runs the executable across a hold, lost publication response, offline and busy hosts", async () => {
  using f = fixture();
  f.mark("pressure");
  await expect(f.run()).rejects.toThrow("pressure");
  f.clear("pressure");
  await expect(f.run()).rejects.toThrow("lost response");
  f.mark("host1.offline");
  await expect(f.run()).rejects.toThrow("unavailable");
  expect(f.switches()).toEqual(["host0 " + version, "host2 " + version]);
  f.clear("host1.offline");
  f.mark("host1.busy");
  await expect(f.run()).rejects.toThrow("Drain blocked");
  f.clear("host1.busy");
  await f.run();
  await f.run();
  expect(f.promotions()).toBe(1);
  expect(new Set(NodeFS.readFileSync(f.at("workloads"), "utf8").trim().split("\n"))).toEqual(
    new Set([
      "checks=release:checks",
      "build=release:build",
      "prepareLinux=release:prepareLinux",
      "upload=release:upload",
      "verify=release:verify-download",
      "distribute=release:distribute",
      "install=release:install",
    ]),
  );
  expect(f.switches()).toEqual([0, 2, 1, 3].map((i) => "host" + i + " " + version));
}, 30000);
it("rechecks approval before dependent hosts switch", async () => {
  using f = fixture();
  await expect(f.run()).rejects.toThrow("lost response");
  f.mark("host0.revokeAfterLaunch");
  await expect(f.run()).rejects.toThrow("Switch outcome unknown");
  expect(NodeFS.existsSync(f.at("host0/fence"))).toBe(true);
  expect(NodeFS.existsSync(f.at("host0/released"))).toBe(false);
  expect(NodeFS.readFileSync(f.at("launches"), "utf8").trim()).toBe("host0 " + version);
  expect(f.switches()).toEqual(["host0 " + version]);
  const { rows } = JSON.parse(NodeFS.readFileSync(f.at("distribution.json"), "utf8"));
  expect(rows).toContainEqual(expect.objectContaining({ host: "host0", state: "uncertain" }));
  for (const host of ["host1", "host2", "host3"]) {
    expect(rows).toContainEqual(expect.objectContaining({ host, state: "staged" }));
  }
}, 30000);
it("leaves the host stopped when approval changes during backup", async () => {
  using f = fixture();
  await expect(f.run()).rejects.toThrow("lost response");
  f.mark("host0.revokeBeforeReplace");
  await expect(f.run()).rejects.toThrow("Switch outcome unknown");
  expect(NodeFS.existsSync(f.at("host0/fence"))).toBe(true);
  expect(NodeFS.existsSync(f.at("host0/released"))).toBe(false);
  expect(NodeFS.existsSync(f.at("launches"))).toBe(false);
  expect(NodeFS.existsSync(f.at("host0/stopped"))).toBe(true);
  expect(NodeFS.existsSync(f.at("switches"))).toBe(false);
  const { rows } = JSON.parse(NodeFS.readFileSync(f.at("distribution.json"), "utf8"));
  expect(rows).toContainEqual(expect.objectContaining({ host: "host0", state: "uncertain" }));
}, 30000);
it("halts dependent activation after rollback", async () => {
  using f = fixture();
  await expect(f.run()).rejects.toThrow("lost response");
  f.mark("host0.fail");
  await expect(f.run()).rejects.toThrow("health");
  await expect(f.run()).rejects.toThrow("health");
  expect(f.switches()).toEqual(["host0 " + version, "host0 0.0.125"]);
}, 30000);
it("fences delayed releases and retired acquisitions", async () => {
  using f = fixture();
  const capacity = releaseCapacity(f.at("ledger"), async () => ({
    state: "admit",
    sampledAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
    expiresAt: DateTime.toEpochMillis(DateTime.nowUnsafe()) + 5000,
    available: { bytes: 100, millicores: 100 },
  }));
  const call = (acquisition: string, action: Request["action"]) =>
    capacity(
      {
        directory: f.directory,
        scope: f.scope,
        phase: "upload",
        acquisition,
        action,
        residentBytes: 0,
        incrementalBytes: 100,
      },
      { workload: "release:upload", bytes: 100, millicores: 100 },
    );
  await call("old", "acquire");
  await call("old", "release");
  await call("new", "acquire");
  await call("old", "release");
  expect((await call("other", "acquire")).status).toBe("waiting");
  await expect(call("old", "acquire")).rejects.toThrow("retired");
  await call("new", "release");
  expect((await call("other", "acquire")).status).toBe("done");
});
it("reconciles a lost release with the saved token even after Stop", async () => {
  using f = fixture();
  const seen: string[] = [];
  const attempt = () =>
    runJob(
      f.directory,
      async ({ action, phase, acquisition }) => {
        if (phase === "checks") seen.push(acquisition);
        if (action === "acquire") return { status: "waiting", reason: "busy" };
        if (phase === "checks" && seen.length === 2) throw Error("lost release");
        return { status: "done" };
      },
      undefined,
      () => {},
    );
  await expect(attempt()).rejects.toThrow("lost release");
  f.mark("STOP");
  await expect(attempt()).rejects.toThrow("stopped");
  expect(seen).toHaveLength(3);
  expect(new Set(seen).size).toBe(1);
  f.clear("STOP");
  await expect(attempt()).rejects.toThrow("stopped");
  expect(seen).toHaveLength(3);
});

it("finishes in one invocation when an offline host reconnects and drains", async () => {
  using f = fixture(false);
  f.mark("host1.offline");
  const waits: string[] = [];
  await f.run(async (details) => {
    const reply = JSON.parse(details);
    expect(reply.disposition).toBe("deferred-host");
    expect(reply.phase).toBe("install");
    expect(f.switches()).toEqual(["host0 " + version, "host2 " + version]);
    const db = new NodeSqlite.DatabaseSync(f.at("claims.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT token FROM claims WHERE released=0").all()).toEqual([]);
    } finally {
      db.close();
    }
    waits.push(reply.reason);
    if (waits.length === 1) {
      f.clear("host1.offline");
      f.mark("host1.busy");
    } else {
      f.clear("host1.busy");
    }
  });
  expect(waits).toEqual([
    expect.stringContaining("unavailable"),
    expect.stringContaining("Drain blocked"),
  ]);
  expect(f.promotions()).toBe(1);
  expect(f.switches()).toEqual([0, 2, 1, 3].map((i) => "host" + i + " " + version));
}, 30000);
it("blocks dependents while supervisor release remains unconfirmed", async () => {
  using f = fixture(false);
  f.mark("host0.paused");
  await expect(f.run()).rejects.toThrow();
  await expect(f.run()).rejects.toThrow();
  expect(f.switches()).toEqual(["host0 " + version]);
  expect(NodeFS.existsSync(f.at("host0/fence"))).toBe(true);
}, 30000);
it("reconciles a lost release response without a second switch", async () => {
  using f = fixture(false);
  f.mark("host0.lostRelease");
  await expect(f.run()).rejects.toThrow();
  expect(f.switches()).toEqual(["host0 " + version]);
  await f.run();
  expect(f.switches().filter((row) => row.startsWith("host0 "))).toEqual(["host0 " + version]);
}, 30000);
it.each(["crashAfterStop", "crashAfterReplace"])(
  "restores the stopped service after adapter exit at %s",
  async (point) => {
    using f = fixture(false);
    f.mark("host0." + point);
    await expect(f.run()).rejects.toThrow();
    expect(NodeFS.existsSync(f.at("host0/stopped"))).toBe(true);
    await expect(f.run()).rejects.toThrow("Recovered interrupted switch");
    await expect(f.run()).rejects.toThrow();
    expect(NodeFS.readFileSync(f.at("launches"), "utf8")).toBe("host0 0.0.125\n");
    expect(NodeFS.existsSync(f.at("host0/fence"))).toBe(false);
    if (point === "crashAfterReplace")
      expect(f.switches()).toEqual(["host0 " + version, "host0 0.0.125"]);
    else expect(NodeFS.existsSync(f.at("switches"))).toBe(false);
  },
  30000,
);

it.each(["crashAfterLaunch", "crashBeforeRelease"])(
  "recovers the exact fenced attempt after supervisor exit at %s",
  async (point) => {
    using f = fixture(false);
    f.mark("host0." + point);
    await expect(f.run()).rejects.toThrow();
    f.clear("host0." + point);
    const fence = f.at("host0/fence");
    const attempt = NodeFS.readFileSync(fence, "utf8");
    expect(NodeFS.existsSync(f.at("host0/stopped"))).toBe(false);
    NodeFS.writeFileSync(fence, "another-attempt");
    await expect(f.run()).rejects.toThrow();
    expect(NodeFS.readFileSync(fence, "utf8")).toBe("another-attempt");
    NodeFS.writeFileSync(fence, attempt);
    f.mark("host0.fail");
    await expect(f.run()).rejects.toThrow();
    expect(NodeFS.readFileSync(fence, "utf8")).toBe(attempt);
    expect(f.switches()).toEqual(["host0 " + version]);
    f.clear("host0.fail");
    await f.run();
    expect(NodeFS.readFileSync(f.at("host0/released"), "utf8")).toBe(attempt);
    expect(NodeFS.existsSync(fence)).toBe(false);
    expect(f.switches().sort()).toEqual([0, 1, 2, 3].map((i) => "host" + i + " " + version));
    expect(NodeFS.readFileSync(f.at("launches"), "utf8").trim().split("\n").sort()).toEqual(
      f.switches().sort(),
    );
  },
  30000,
);

it("verifies independent hosts while the mini is offline and an Office host is busy", async () => {
  using f = fixture(false, true);
  f.mark("host0.offline");
  f.mark("host1.busy");
  let polls = 0;
  await f.run(async () => {
    polls += 1;
    expect(polls).toBe(1);
    expect(f.switches().sort()).toEqual(["host2 " + version, "host3 " + version]);
    f.clear("host0.offline");
    f.clear("host1.busy");
  });
  expect(polls).toBe(1);
  expect(f.switches().sort()).toEqual(f.scope.destinations.map((h) => h + " " + version));
  expect(NodeFS.readFileSync(f.at("notifications"), "utf8").trim().split("\n").sort()).toEqual(
    f.scope.destinations,
  );
  const db = new NodeSqlite.DatabaseSync(f.at("receipts.sqlite"), { readOnly: true });
  try {
    const read = db.prepare("SELECT value FROM events WHERE key=? ORDER BY id DESC LIMIT 1");
    expect(read.get("elapsedMs:packaging")?.value).toBe("11");
    expect(read.get("elapsedMs:notarization")?.value).toBe("7");
    for (const phase of ["checks", "build", "prepareLinux", "distribute", "wait", "install"])
      expect(Number(read.get("elapsedMs:" + phase)?.value)).toBeGreaterThanOrEqual(0);
    expect(Number(read.get("approvalToVerifiedMs")?.value)).toBeGreaterThan(0);
  } finally {
    db.close();
  }
}, 30000);

it("refuses a forged preparation receipt before publication", async () => {
  using f = fixture(false, true);
  f.mark("build.tamper");
  await expect(f.run()).rejects.toThrow("Invalid release proof for build");
  expect(f.promotions()).toBe(0);
}, 30000);

it("checks final bytes against the signed proof after a publication interruption", async () => {
  using f = fixture(true, true);
  await expect(f.run()).rejects.toThrow("lost response");
  NodeFS.appendFileSync(f.at("artifacts/" + names[2]), "changed");
  await expect(f.run()).rejects.toThrow("Final assets differ");
  expect(f.promotions()).toBe(1);
  expect(NodeFS.existsSync(f.at("switches"))).toBe(false);
}, 30000);
