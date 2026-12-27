// @effect-diagnostics nodeBuiltinImport:off - Standalone release tooling.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeProcess from "node:process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, onTestFinished } from "vite-plus/test";
import { releaseInstaller, type InstallerHost } from "./release-installer.ts";

function hash(content: string) {
  return NodeCrypto.createHash("sha512").update(content).digest("base64");
}

async function fixture() {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-install-"));
  onTestFinished(() => NodeFSP.rm(directory, { recursive: true, force: true }));
  const stagedPackage = NodePath.join(directory, "staged");
  const previous = NodePath.join(directory, "package");
  const profile = NodePath.join(directory, "profile");
  const queue = { queued: ["a", "b", "c"], delivered: ["prior"] };
  await NodeFSP.writeFile(stagedPackage, "new");
  await NodeFSP.writeFile(previous, "old");
  await NodeFSP.writeFile(profile, JSON.stringify({ running: "stale", ...queue }));
  const target = { host: "office", installed: "old", target: "new", sha512: hash("new") };
  const status: Awaited<ReturnType<InstallerHost["status"]>> = {
    host: "office",
    installed: "old",
    running: "old",
    physicalHealthy: true,
    recoveryReachable: true,
    nativeUpdate: false,
  };
  const actions: string[] = [];
  let busy = false;
  const host: InstallerHost = {
    directory,
    commit: "commit",
    stagedPackage,
    reversible: true,
    held: () => false,
    released: async () => !busy,
    acquire: async () => {
      if (busy) return undefined;
      busy = true;
      return async () => {
        busy = false;
      };
    },
    drain: async () => ({
      ...queue,
      complete: true,
      active: 0,
      pendingSends: 0,
      approvals: 0,
      inFlight: 0,
    }),
    status: async () => ({ ...status }),
    stop: async (version) => {
      expect(status.running).toBe(version);
      actions.push("stop " + version);
      status.running = null;
    },
    snapshot: async () => {
      expect(status.running).toBeNull();
      return { previous, profile };
    },
    verifyBackup: async (saved, packageFile, version) =>
      (await NodeFSP.readFile(saved, "utf8")) === JSON.stringify({ running: "stale", ...queue }) &&
      (await NodeFSP.readFile(packageFile, "utf8")) === version,
    replace: async (expected, version, file, digest) => {
      expect(status.running).toBeNull();
      expect(status.installed).toBe(expected);
      const bytes = await NodeFSP.readFile(file, "utf8");
      expect(hash(bytes)).toBe(digest);
      expect(bytes).toBe(version);
      actions.push("replace " + version);
      await NodeFSP.copyFile(file, previous);
      status.installed = version;
    },
    launch: async (version) => {
      expect(status.running).toBeNull();
      expect(status.installed).toBe(version);
      status.running = version;
      actions.push("launch " + version);
    },
    session: async () => ({
      ...queue,
      reconnected: true,
      signedIn: true,
      workspaceUsable: true,
      agentRoundTrip: true,
      manualReloads: 0,
    }),
  };
  return { target, host, status, actions, profile, ...releaseInstaller(host) };
}

it("retains three queued IDs despite stale running metadata and reconciles without replay", async () => {
  const { host, target, activate, inspect, actions } = await fixture();
  const probe = host.session;
  host.session = async () => ({
    ...(await probe()),
    queued: ["b"],
    delivered: ["prior", "a", "c"],
  });
  const result = await activate(target);
  expect(result.state).toBe("healthy");
  expect(await inspect(target)).toMatchObject({
    ...result,
    sha512: target.sha512,
    commit: "commit",
  });
  await activate(target);
  expect(actions).toEqual(["stop old", "replace new", "launch new"]);
  expect(await NodeFSP.readFile(result.evidence, "utf8")).toContain("backup-verified");
});

it.each(["active", "pendingSends", "approvals", "inFlight"])("defers on %s", async (key) => {
  const { host, target, activate, actions } = await fixture();
  const drain = host.drain;
  host.drain = async () => ({ ...(await drain()), [key]: 1 });
  expect(await activate(target)).toMatchObject({ state: "waiting" });
  expect(actions).toEqual([]);
  host.drain = drain;
  expect((await activate(target)).state).toBe("healthy");
});

it.each([
  { signedIn: false },
  { workspaceUsable: false },
  { manualReloads: 1 },
  { agentRoundTrip: false },
  { reconnected: false },
  { queued: ["a"] },
  { delivered: ["prior", "a"] },
])("restores on unhealthy session %o", async (failure) => {
  const { host, target, status, activate, inspect, actions } = await fixture();
  const probe = host.session;
  host.session = async () => ({ ...(await probe()), ...(status.running === "new" ? failure : {}) });
  expect((await activate(target)).state).toBe("rolled-back");
  expect(actions.slice(-3)).toEqual(["stop new", "replace old", "launch old"]);
  expect((await inspect(target))?.state).toBe("rolled-back");
});

it("relaunches the old package when the stopped backup is incomplete", async () => {
  const { target, activate, profile, actions } = await fixture();
  await NodeFSP.writeFile(profile, "partial");
  const result = await activate(target);
  expect(result).toMatchObject({ state: "rolled-back", blocker: "Backup incomplete" });
  expect(actions).toEqual(["stop old", "launch old"]);
  expect(await NodeFSP.readFile(result.evidence, "utf8")).not.toContain("backup-verified");
});

it("detects native competition and checks again after draining", async () => {
  const { target, activate, status, host, actions } = await fixture();
  status.nativeUpdate = true;
  expect((await activate(target)).state).toBe("waiting");
  status.nativeUpdate = false;
  const drain = host.drain;
  host.drain = async () => {
    status.installed = "unexpected";
    return drain();
  };
  await expect(activate(target)).rejects.toThrow("version check");
  expect(actions).toEqual([]);
});

it("recovers when launch fails with the server fully stopped", async () => {
  const { target, activate, status, actions, host } = await fixture();
  const launch = host.launch;
  host.launch = async (version) => {
    if (version === "new") throw Error("Launch failed");
    await launch(version);
  };
  expect((await activate(target)).state).toBe("rolled-back");
  expect(status.running).toBe("old");
  expect(actions).toEqual(["stop old", "replace new", "replace old", "launch old"]);
});

it("leaves a failed recovery uncertain and prevents another switch", async () => {
  const { target, activate, inspect, host, actions } = await fixture();
  host.session = async () => {
    throw Error("Disconnected");
  };
  await expect(activate(target)).rejects.toThrow("Disconnected");
  expect(await inspect(target)).toBeUndefined();
  await expect(activate(target)).rejects.toThrow("prior installation");
  expect(actions.filter((action) => action === "replace new")).toHaveLength(1);
});

it("probes the host and restores a service with its original process gone", async () => {
  const { target, host, activate, status } = await fixture();
  async function start() {
    const child = NodeChildProcess.spawn(
      NodeProcess.execPath,
      ["-e", "process.stdin.resume(); process.stdout.write('ready')"],
      { stdio: "pipe" },
    );
    onTestFinished(() => {
      if (child.exitCode === null) child.kill();
    });
    await NodeEvents.EventEmitter.once(child.stdout, "data");
    return child;
  }
  const original = await start();
  let service = original;
  const stop = host.stop;
  host.stop = async (version) => {
    const exited = NodeEvents.EventEmitter.once(service, "exit");
    service.stdin.end();
    await exited;
    await stop(version);
  };
  let probed = false;
  host.status = async () => {
    if (service.exitCode !== null) {
      expect(status.running).toBeNull();
      probed = true;
    }
    return { ...status };
  };
  const launch = host.launch;
  host.launch = async (version) => {
    if (version === "new") throw Error("Bad executable");
    service = await start();
    await launch(version);
  };
  expect((await activate(target)).state).toBe("rolled-back");
  expect(probed).toBe(true);
  expect(original.exitCode).toBe(0);
  expect(service.exitCode).toBeNull();
});

it("holds delivery if rollback loses a newly observed receipt", async () => {
  const { host, target, activate, inspect, status } = await fixture();
  const delivery: string[] = [];
  host.acquire = async () => async (action) => {
    delivery.push(action);
  };
  const session = host.session;
  host.session = async () =>
    status.running === "new"
      ? { ...(await session()), queued: ["b", "c"], delivered: ["prior", "a"], signedIn: false }
      : session();
  await expect(activate(target)).rejects.toThrow("Queue receipt mismatch");
  expect(await inspect(target)).toBeUndefined();
  expect(delivery).toEqual(["pause", "pause"]);
});

it("defers competing installers without stopping work", async () => {
  const { host, activate, target, actions } = await fixture();
  const release = await host.acquire("other", "install");
  expect((await activate(target)).state).toBe("waiting");
  expect(actions).toEqual([]);
  await release?.("resume");
});

it("requires receipt continuity after the delivery fence opens", async () => {
  const { host, target, activate, inspect, actions } = await fixture();
  const session = host.session;
  let released = false;
  host.acquire = async () => async () => {
    released = true;
  };
  host.released = async () => released;
  host.session = async () => ({
    ...(await session()),
    queued: released ? ["b", "c"] : ["a", "b", "c"],
  });
  await expect(activate(target)).rejects.toThrow("Queue receipt mismatch");
  await expect(inspect(target)).rejects.toThrow("Queue receipt mismatch");
  host.session = async () => ({
    ...(await session()),
    queued: ["b", "c"],
    delivered: ["prior", "a"],
  });
  expect((await inspect(target))?.state).toBe("healthy");
  expect(actions).toEqual(["stop old", "replace new", "launch new"]);
});

it.each(["replace new", "launch new", "stop new", "replace old"])(
  "holds recovery after %s and resumes without replay",
  async (boundary) => {
    const { host, target, activate, actions, status, inspect } = await fixture();
    const session = host.session;
    host.session = async () => ({ ...(await session()), signedIn: status.running === "old" });
    host.held = () => actions.at(-1) === boundary;
    await expect(activate(target)).rejects.toThrow("Stopped or held");
    const paused = [...actions];
    expect(paused.at(-1)).toBe(boundary);
    expect(await inspect(target)).toBeUndefined();
    expect(actions).toEqual(paused);
    host.held = () => false;
    expect(await inspect(target)).toMatchObject({ state: "rolled-back" });
    expect(actions).toEqual([
      "stop old",
      "replace new",
      ...(boundary === "replace new" ? [] : ["launch new", "stop new"]),
      "replace old",
      "launch old",
    ]);
  },
);

it("never retries a rollback mutation with no confirmed outcome", async () => {
  const { host, target, activate, status, inspect } = await fixture();
  const session = host.session;
  host.session = async () => ({ ...(await session()), signedIn: status.running === "old" });
  const stop = host.stop;
  let attempts = 0;
  host.stop = async (version) => {
    if (version === "old") return stop(version);
    attempts++;
    throw Error("Lost response");
  };
  await expect(activate(target)).rejects.toThrow("Lost response");
  await expect(inspect(target)).rejects.toThrow("Unconfirmed recovery action");
  expect(attempts).toBe(1);
});

it("keeps delivery fenced when permission changes during health verification", async () => {
  const { host, target, activate, actions } = await fixture();
  let held = false;
  const modes: string[] = [];
  host.held = () => held;
  const session = host.session;
  host.session = async () => {
    held = true;
    return session();
  };
  host.acquire = async () => async (mode) => {
    modes.push(mode);
  };
  await expect(activate(target)).rejects.toThrow("Delivery paused");
  expect(modes).toEqual(["pause"]);
  expect(actions).toEqual(["stop old", "replace new", "launch new"]);
});

it("reconciles a held preflight without starting a second switch", async () => {
  const { host, target, activate, inspect, actions } = await fixture();
  let held = false;
  let released = false;
  host.held = () => held;
  host.acquire = async (_, mode) => {
    if (mode === "install" && !released) held = true;
    return async (delivery) => {
      released = delivery === "resume";
    };
  };
  host.released = async () => released;
  expect((await activate(target)).state).toBe("waiting");
  expect(released).toBe(false);
  expect(actions).toEqual([]);
  held = false;
  expect((await inspect(target))?.state).toBe("not-started");
  expect(released).toBe(true);
  expect((await activate(target)).state).toBe("healthy");
  expect(actions).toEqual(["stop old", "replace new", "launch new"]);
});
