// @effect-diagnostics nodeBuiltinImport:off - Disposable release fixtures.
import { it, expect } from "@effect/vitest";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import { runJob, type Request } from "./release-job.ts";
import { forkDesktopReleaseAssetNames } from "./fork-desktop-version.ts";
import { desktopAssets, type github } from "./lib/fork-publication.ts";
import { withJournal } from "./lib/release-journal.ts";

const version = "0.0.126";
const commit = "a".repeat(40);
const names = forkDesktopReleaseAssetNames(version);
function fixture() {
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
  const scope = {
    approval: "synthetic",
    notes: "test",
    commit,
    version,
    base: commit,
    testedTree: commit,
    linux: true,
    adapter: "/fixture",
    destinations: ["one", "two"],
    recovery: "restore",
    peaks,
  };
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
  const state = {
    created: false,
    id: "R1",
    loseCreate: false,
    creates: 0,
    published: false,
    wait: false,
    waitBuild: false,
    uncertainLinux: false,
    acquisitions: new Set<string>(),
    runs: [] as string[],
    losePublish: false,
    loseInstall: false,
    stop: false,
    corrupt: false,
    installed: false,
    signed: true,
    healthy: ["one", "two"],
    promotions: 0,
    installs: 0,
  };
  const assets: { name: string; size: number }[] = [];
  const remote: ReturnType<typeof github> = {
    inspect: () =>
      state.created
        ? {
            id: state.id,
            isDraft: !state.published,
            isPrerelease: false,
            tagName: version,
            targetCommitish: commit,
            assets,
          }
        : undefined,
    tag: () => (state.published ? commit : ""),
    create: () => {
      state.creates++;
      if (state.loseCreate) throw Error("lost create");
      state.created = true;
    },
    upload: (p, name) => {
      expect(assets.some((a) => a.name === name)).toBe(false);
      assets.push({ name, size: p.assets.find((a) => a.name === name)!.size });
      if (state.stop) NodeFS.writeFileSync(NodePath.join(directory, "STOP"), "");
    },
    promote: () => {
      state.promotions++;
      state.published = true;
      if (state.losePublish) throw Error("lost promotion");
    },
    download: (_, dest) => {
      for (const name of names)
        NodeFS.copyFileSync(NodePath.join(output, name), NodePath.join(dest, name));
      if (state.corrupt) NodeFS.writeFileSync(NodePath.join(dest, names[2]!), "corrupt");
    },
  };
  const requests: Request[] = [];
  const leases = new Set<string>();
  const run = (wait?: (reason: string) => Promise<void>) =>
    runJob(
      directory,
      async (r) => {
        requests.push(r);
        const { phase, action } = r;
        if (action === "acquire") {
          expect(state.acquisitions.has(r.acquisition)).toBe(false);
          state.acquisitions.add(r.acquisition);
          if (phase === "build" && state.waitBuild) return { status: "waiting", reason: "CPU" };
          if (phase === "upload") {
            expect(leases.size).toBe(0);
            if (state.wait)
              return {
                status: "waiting",
                reason: "pressure",
                availableBytes: 50,
                pendingBytes: 10,
              };
          }
          leases.add(phase);
        }
        if (action === "release") leases.delete(phase);
        if (action === "run") {
          state.runs.push(phase);
          if (phase === "prepareLinux" && state.uncertainLinux)
            return { status: "uncertain", reason: "unknown build outcome" };
        }
        if (action === "inspect" && !(phase === "install" && state.installed))
          return { status: "missing" };
        if (phase === "install" && action === "run") {
          expect(r.verifiedPublic).toBeTruthy();
          state.installs++;
          state.installed = true;
          if (state.loseInstall) throw Error("lost installer");
        }
        return {
          status: "done",
          evidence: "fixture",
          checks: {
            accepted: true,
            testedTree: commit,
            base: commit,
            tests: "pass",
            lint: "pass",
            typecheck: "pass",
            comparison: "same",
          },
          build: { commit, signed: state.signed, notarized: true, packaged: true },
          healthy: state.healthy,
        };
      },
      remote,
      () => {},
      wait,
    );
  return {
    directory,
    output,
    state,
    assets,
    leases,
    requests,
    file,
    run,
    [Symbol.dispose]() {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
}

it("resumes waits and lost replies without repeating publication or installation", async () => {
  using f = fixture();
  f.state.wait = true;
  await expect(f.run()).rejects.toThrow("pressure");
  expect(f.leases.size).toBe(0);
  f.state.wait = false;
  f.state.losePublish = true;
  await expect(f.run()).rejects.toThrow("lost promotion");
  f.state.loseInstall = true;
  await expect(f.run()).rejects.toThrow("lost installer");
  await f.run();
  await f.run();
  expect(f.state.installs).toBe(1);
  expect(f.state.promotions).toBe(1);
  expect(f.assets).toHaveLength(4);
  expect(f.leases.size).toBe(0);
});
it("preserves Stop between uploads across restarts", async () => {
  using f = fixture();
  f.state.stop = true;
  await expect(f.run()).rejects.toThrow("stopped");
  NodeFS.rmSync(NodePath.join(f.directory, "STOP"));
  await expect(f.run()).rejects.toThrow("stopped");
  expect(f.assets).toHaveLength(1);
  expect(f.state.promotions).toBe(0);
});
it("refuses conflicting drafts and mismatched downloaded blockmaps", async () => {
  using f = fixture();
  f.state.created = true;
  f.assets.push({ name: names[0]!, size: 999 });
  await expect(f.run()).rejects.toThrow("conflict");
  f.assets.pop();
  f.state.corrupt = true;
  await expect(f.run()).rejects.toThrow("hash conflict");
  expect(f.state.promotions).toBe(0);
});
it("rejects an altered manifest", async () => {
  using f = fixture();
  const path = NodePath.join(f.output, "latest-mac.yml");
  NodeFS.writeFileSync(path, NodeFS.readFileSync(path, "utf8").replace(/size: \d+/, "size: 1"));
  await expect(desktopAssets(f.output, version)).rejects.toThrow("Manifest differs");
});
it("excludes concurrent writers and refuses scope drift", async () => {
  using f = fixture();
  await withJournal(f.directory, NodeFS.readFileSync(f.file, "utf8"), async () => {
    await expect(f.run()).rejects.toThrow("locked");
  });
  NodeFS.writeFileSync(f.file, NodeFS.readFileSync(f.file, "utf8").replace("restore", "changed"));
  await expect(f.run()).rejects.toThrow("scope changed");
});

it("blocks unsigned builds and incomplete health receipts", async () => {
  using f = fixture();
  f.state.signed = false;
  await expect(f.run()).rejects.toThrow("signed");
  expect(f.state.created).toBe(false);
  f.state.signed = true;
  f.state.healthy = ["one"];
  await expect(f.run()).rejects.toThrow("destinations");
  f.state.healthy.push("two");
  await f.run();
  expect(f.state.installs).toBe(1);
});

it("does not retry an uncertain create or adopt a replacement release", async () => {
  using f = fixture();
  f.state.loseCreate = true;
  await expect(f.run()).rejects.toThrow("lost create");
  await expect(f.run()).rejects.toThrow("Uncertain");
  expect(f.state.creates).toBe(1);
  f.state.created = true;
  f.state.corrupt = true;
  await expect(f.run()).rejects.toThrow("hash conflict");
  f.state.id = "R2";
  await expect(f.run()).rejects.toThrow("identity changed");
  expect(f.state.promotions).toBe(0);
});

it("reconsiders multiple capacity waits in one invocation without replaying successful work", async () => {
  using f = fixture();
  f.state.waitBuild = true;
  f.state.wait = true;
  const waits: string[] = [];
  await f.run(async (details) => {
    expect(f.leases.size).toBe(0);
    const { phase, reason } = JSON.parse(details);
    waits.push(reason);
    if (phase === "build") f.state.waitBuild = false;
    if (waits.length === 3) f.state.wait = false;
    expect(waits.length).toBeLessThanOrEqual(3);
  });
  expect(waits).toEqual(["CPU", "pressure", "pressure"]);
  expect(f.state.runs).toEqual(["checks", "prepareLinux", "build", "distribute", "install"]);
  expect(f.state.creates).toBe(1);
  expect(f.state.promotions).toBe(1);
  expect(f.state.installs).toBe(1);
  expect(f.leases.size).toBe(0);
});

it("honors Stop and hold during a wait before reacquiring capacity", async () => {
  for (const marker of ["STOP", "HOLD"]) {
    using f = fixture();
    f.state.wait = true;
    let attempts = 0;
    await expect(
      f.run(async () => {
        attempts = f.state.acquisitions.size;
        NodeFS.writeFileSync(NodePath.join(f.directory, marker), "");
        f.state.wait = false;
      }),
    ).rejects.toThrow(marker === "STOP" ? "stopped" : "paused");
    expect(f.state.acquisitions.size).toBe(attempts);
    expect(f.state.creates).toBe(0);
    expect(f.leases.size).toBe(0);
  }
});

it("pauses on an uncertain parallel build even when the other build is waiting", async () => {
  using f = fixture();
  f.state.waitBuild = true;
  f.state.uncertainLinux = true;
  await expect(
    f.run(async () => {
      throw Error("unexpected retry");
    }),
  ).rejects.toThrow("unknown build outcome");
  expect(f.leases.size).toBe(0);
  expect(f.state.runs).toEqual(["checks", "prepareLinux"]);
});

it("reserves full ordinary, parallel build and remote phase peaks without claim evidence", async () => {
  using f = fixture();
  await f.run();
  const acquired = new Map<string, string>();
  for (const request of f.requests) {
    const { phase, action, acquisition } = request;
    expect(request.residentBytes).toBe(0);
    expect(request.incrementalBytes).toBe(request.scope.peaks[phase].bytes);
    if (action === "acquire") acquired.set(phase, acquisition);
    expect(acquisition).toBe(acquired.get(phase));
  }
  expect([...acquired.keys()].sort()).toEqual([
    "build",
    "checks",
    "distribute",
    "install",
    "prepareLinux",
    "upload",
    "verify",
  ]);
});

it("does not reconsider a wait until release of its exact claim is confirmed", async () => {
  using f = fixture();
  const tokens: string[] = [];
  await expect(
    runJob(
      f.directory,
      async ({ action, acquisition }) => {
        tokens.push(acquisition);
        return { status: action === "acquire" ? "waiting" : "uncertain" };
      },
      undefined,
      () => {},
      async () => {
        throw Error("unexpected retry");
      },
    ),
  ).rejects.toThrow("Capacity release unconfirmed");
  expect(tokens).toHaveLength(6);
  expect(new Set(tokens.slice(0, 3)).size).toBe(3);
  expect(tokens.slice(3).sort()).toEqual(tokens.slice(0, 3).sort());
});

it("starts independent preparations together and blocks publication on rejected checks", async () => {
  using f = fixture();
  const started = new Set<string>();
  const ready = Promise.withResolvers<void>();
  await expect(
    runJob(
      f.directory,
      async ({ phase, action }) => {
        if (action === "inspect") return { status: "missing" };
        if (action !== "run") return { status: "done" };
        started.add(phase);
        if (started.size === 3) ready.resolve();
        await ready.promise;
        return {
          status: "done",
          evidence: phase,
          build: { commit, signed: true, notarized: true, packaged: true },
        };
      },
      undefined,
      () => {},
    ),
  ).rejects.toThrow("Missing exact-tree checks");
  expect([...started].sort()).toEqual(["build", "checks", "prepareLinux"]);
});
