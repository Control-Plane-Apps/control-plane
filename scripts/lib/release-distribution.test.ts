// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { distributionJob } from "./release-distribution-job.ts";
import {
  buildPackages,
  distributeRelease,
  distributeFromJournal,
  planBuilds,
  stageAsset,
  type DistributionOptions,
  type Destination,
  type DistributionRow,
} from "./release-distribution.ts";

const linux = {
  platform: "linux",
  arch: "x64",
  nativeModules: "abi",
  systemLibraries: "libc",
  runtime: "24",
  host: "a",
} as const;
it("starts Linux during Mac packaging, sharing only exact profiles without configuration", async () => {
  const started: string[] = [];
  const apple = Promise.withResolvers<void>();
  const result = buildPackages(
    [{ ...linux, platform: "darwin", host: "m" }, linux, { ...linux, host: "b" }],
    async (profile) => {
      started.push(profile.platform);
      expect(profile).not.toHaveProperty("host");
      if (profile.platform === "darwin") await apple.promise;
      return profile.platform;
    },
  );
  expect(started).toEqual(["darwin", "linux"]);
  apple.resolve();
  expect((await result)[1]?.hosts).toEqual(["a", "b"]);
  for (const field of ["arch", "nativeModules", "systemLibraries", "runtime"]) {
    expect(planBuilds([linux, { ...linux, host: "b", [field]: "other" }])).toHaveLength(2);
  }
  expect(() => planBuilds([{ ...linux, runtime: "" }])).toThrow();
});

it("only exposes verified bytes, rechecks retained files and cleans interrupted downloads", async () => {
  const cache = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-cache-"));
  const asset = { size: 2, sha512: NodeCrypto.createHash("sha512").update("ok").digest("base64") };
  const download = async function* () {
    yield Buffer.from("ok");
  };
  try {
    for (const data of ["o", "no", "bad"]) {
      await expect(
        stageAsset(cache, asset, async function* () {
          yield Buffer.from(data);
        }),
      ).rejects.toThrow();
    }
    await expect(NodeFSP.readdir(cache)).resolves.toEqual([]);
    const path = await stageAsset(cache, asset, download);
    await expect(
      stageAsset(cache, asset, () => {
        throw Error("unexpected");
      }),
    ).resolves.toBe(path);
    await NodeFSP.writeFile(path, "no");
    await expect(stageAsset(cache, asset, download)).rejects.toThrow(/mismatch/);
  } finally {
    await NodeFSP.rm(cache, { recursive: true });
  }
});

function fleet() {
  const events: string[] = [];
  const log: DistributionRow[] = [];
  const options: DistributionOptions = {
    targets: (["macbook", "office", "office", "mini"] as const).map((role, index) => ({
      role,
      host: String(index),
      installed: "125",
      target: "126",
      sha512: Buffer.alloc(64, 1).toString("base64"),
    })),
    previous: [],
    stopped: () => false,
    checkpoint: async (row) => {
      log.push(row);
    },
    notify: async () => {
      throw Error("lost notification");
    },
    stage: async ({ host }) => {
      events.push("stage" + host);
      return { state: "staged", evidence: "cache/" + host };
    },
    activate: async ({ host, target }) => {
      events.push("activate" + host);
      return { state: "healthy", installed: target, evidence: "receipt/" + host };
    },
  };
  return { options, events, log };
}

it("stages in parallel and waits for both parallel Office receipts before the final switch", async () => {
  const { options, events } = fleet();
  const both = Promise.withResolvers<void>();
  const run = options.activate;
  options.activate = async (target) => {
    const result = await run(target);
    if (target.role === "office") {
      if (events.includes("activate1") && events.includes("activate2")) both.resolve();
      await both.promise;
    }
    return result;
  };
  const rows = await distributeRelease(options);
  expect(events.slice(0, 4).sort()).toEqual(["stage0", "stage1", "stage2", "stage3"]);
  expect(events.slice(4)).toEqual(["activate3", "activate1", "activate2", "activate0"]);
  expect(rows.every((row) => row.state === "healthy" && row.installed === "126")).toBe(true);
});

it("reconciles offline and busy hosts without repeating completed switches", async () => {
  const { options, events } = fleet();
  const previous = await distributeRelease({
    ...options,
    stage: async (target) =>
      target.host === "1" ? { state: "offline", blocker: "offline" } : options.stage(target),
    activate: async (target) =>
      target.host === "2"
        ? { state: "waiting", blocker: "busy", evidence: "drain" }
        : options.activate(target),
  });
  expect(previous.map((row) => row.state)).toEqual(["staged", "offline", "waiting", "healthy"]);
  expect(events).toContain("activate3");
  events.length = 0;
  await distributeRelease({ ...options, previous });
  expect(events.filter((event) => event.startsWith("stage"))).toEqual(["stage1"]);
  expect(events.filter((event) => event.startsWith("activate")).sort()).toEqual([
    "activate0",
    "activate1",
    "activate2",
  ]);
});

it("halts dependents after a rollback and never retries uncertain installation", async () => {
  for (const failure of ["rollback", "lost", "wrong"]) {
    const { options, events } = fleet();
    const previous = await distributeRelease({
      ...options,
      activate: async () => {
        if (failure === "lost") throw Error("timeout");
        if (failure === "wrong") return { state: "healthy", installed: "125", evidence: "stale" };
        return { state: "rolled-back", blocker: "health", evidence: "recovered" };
      },
    });
    expect(previous[3]?.state).toBe(failure === "rollback" ? "rolled-back" : "uncertain");
    await distributeRelease({ ...options, previous });
    expect(events.filter((event) => event.startsWith("activate"))).toEqual([]);
  }
});

it("honors Stop at intent and rejects changed artifacts on resume", async () => {
  const { options, events, log } = fleet();
  const previous = await distributeRelease({
    ...options,
    stopped: () => log.some((row) => row.state === "switching"),
  });
  expect(events.some((event) => event.startsWith("activate"))).toBe(false);
  await expect(
    distributeRelease({
      ...options,
      previous,
      targets: options.targets.map((target) => ({
        ...target,
        sha512: Buffer.alloc(64, 2).toString("base64"),
      })),
    }),
  ).rejects.toThrow(/scope/);
});

it("keeps a durable intent if the writer dies after switching, without a duplicate on restart", async () => {
  const { options, events } = fleet();
  const records = new Map<string, string>();
  const journal = {
    guard: () => {},
    get: (key: string) => records.get(key),
    save: (key: string, value: string) => {
      if (JSON.parse(value).state === "healthy") throw Error("writer lost");
      records.set(key, value);
    },
  };
  await expect(distributeFromJournal(journal, options)).rejects.toThrow("writer lost");
  const resumed = await distributeFromJournal(journal, options);
  expect(resumed[3]?.state).toBe("switching");
  expect(events.filter((event) => event.startsWith("activate"))).toEqual(["activate3"]);
});

it("runs the job phases separately and reconciles a lost reply using an exact host receipt", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dist-job-"));
  try {
    const { options, events } = fleet();
    const request = {
      directory,
      verifiedPublic: NodePath.join(directory, "verified"),
      scope: { commit: "abc", version: "126", destinations: options.targets.map((t) => t.host) },
      phase: "distribute",
      action: "run",
    };
    await NodeFSP.writeFile(NodePath.join(directory, "scope.json"), JSON.stringify(request.scope));
    let recovered = false;
    const actions = {
      notify: options.notify,
      stage: async (target: Destination, source: string) => {
        expect(source).toBe(request.verifiedPublic);
        return options.stage(target);
      },
      activate: async (target: Destination) => {
        const result = await options.activate(target);
        if (target.role === "mini") throw Error("lost response");
        return result;
      },
      inspect: async (target: Destination) => ({
        state: "healthy" as const,
        host: target.host,
        commit: recovered ? "abc" : "other",
        sha512: target.sha512,
        evidence: "host-receipt",
        installed: "126",
      }),
    };
    const run = () => distributionJob(request, options.targets, actions);
    expect((await run()).status).toBe("done");
    expect(events.every((event) => event.startsWith("stage"))).toBe(true);
    request.phase = "install";
    expect((await run()).status).toBe("uncertain");
    request.action = "inspect";
    expect((await run()).status).toBe("uncertain");
    recovered = true;
    expect((await run()).status).toBe("missing");
    request.action = "run";
    expect(await run()).toMatchObject({ status: "done", healthy: request.scope.destinations });
    expect(events.filter((event) => event.startsWith("stage"))).toHaveLength(4);
    expect(events.filter((event) => event === "activate3")).toHaveLength(1);
    request.action = "inspect";
    expect((await run()).status).toBe("done");
  } finally {
    await NodeFSP.rm(directory, { recursive: true });
  }
});

it("does not invent an install after missing distribution evidence and catches up deferred hosts", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dist-offline-"));
  try {
    const { options, events } = fleet();
    const request = {
      directory,
      verifiedPublic: directory,
      scope: { commit: "abc", version: "126", destinations: options.targets.map((t) => t.host) },
      phase: "install",
      action: "inspect",
    };
    await NodeFSP.writeFile(NodePath.join(directory, "scope.json"), JSON.stringify(request.scope));
    const evidence = NodePath.join(directory, "distribution.json");
    let interrupted = "";
    let offline = true;
    const run = () =>
      distributionJob(request, options.targets, {
        notify: options.notify,
        activate: options.activate,
        inspect: async () => undefined,
        stage: async (target) => {
          if (offline && target.host === "1") {
            if (request.phase === "install") interrupted = await NodeFSP.readFile(evidence, "utf8");
            return { state: "offline", blocker: "no connection" };
          }
          return options.stage(target);
        },
      });
    expect((await run()).status).toBe("uncertain");
    request.phase = "distribute";
    request.action = "run";
    expect((await run()).status).toBe("done");
    request.phase = "install";
    expect((await run()).status).toBe("waiting");
    expect(events.filter((event) => event.startsWith("activate"))).toEqual([
      "activate3",
      "activate2",
    ]);
    // Capture the next catch-up attempt after the other hosts are already healthy.
    expect((await run()).status).toBe("waiting");
    await NodeFSP.writeFile(evidence, interrupted);
    offline = false;
    request.action = "inspect";
    expect((await run()).status).toBe("missing");
    request.action = "run";
    expect((await run()).status).toBe("done");
    expect(events.filter((event) => event.startsWith("activate"))).toEqual([
      "activate3",
      "activate2",
      "activate1",
      "activate0",
    ]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true });
  }
});
