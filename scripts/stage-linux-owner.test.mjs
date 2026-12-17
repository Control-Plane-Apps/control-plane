import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// The disposable packaging check can also run before the workspace tools are installed.
const { test } = process.env.VITEST ? await import("vite-plus/test") : await import("node:test");

const root = NodePath.resolve(import.meta.dirname, "..");

test("Linux owner archive is self-contained and rejects incomplete staging", () => {
  // Keep Git discovery at the pinned checkout while isolating every mutable input.
  const fixture = NodeFS.mkdtempSync(NodePath.join(root, ".vitest-owner-"));
  try {
    checkArchive(fixture);
  } finally {
    NodeFS.rmSync(fixture, { recursive: true, force: true });
  }
});

function checkArchive(fixture) {
  const scripts = NodePath.join(fixture, "apps/server/scripts");
  const output = NodePath.join(fixture, "out");
  const effect = NodePath.join(fixture, "apps/server/node_modules/effect");
  NodeFS.mkdirSync(output);
  NodeFS.mkdirSync(NodePath.join(fixture, "scripts"));
  const stageScript = "scripts/stage-linux-owner.mjs";
  NodeFS.copyFileSync(NodePath.join(root, stageScript), NodePath.join(fixture, stageScript));
  NodeFS.cpSync(NodePath.join(root, "apps/server/scripts"), scripts, { recursive: true });
  NodeFS.cpSync(NodePath.join(root, "patches"), NodePath.join(fixture, "patches"), {
    recursive: true,
  });
  NodeFS.copyFileSync(
    NodePath.join(root, "pnpm-lock.yaml"),
    NodePath.join(fixture, "pnpm-lock.yaml"),
  );
  const localEffect =
    process.env.OWNER_TEST_EFFECT ?? NodePath.join(root, "apps/server/node_modules/effect");
  NodeFS.cpSync(NodeFS.realpathSync(localEffect), effect, { recursive: true });

  const run = () =>
    NodeChildProcess.execFileSync(process.execPath, [stageScript, output], {
      cwd: fixture,
      stdio: "pipe",
    });
  run();
  const archive = NodePath.join(fixture, "owner.tar");
  NodeChildProcess.execFileSync("tar", ["-cf", archive, "-C", output, "linux-owner"]);
  const extracted = NodePath.join(fixture, "linux-owner");
  NodeChildProcess.execFileSync("tar", ["-xpf", archive, "-C", fixture]);
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(extracted, "manifest.json"), "utf8"),
  );
  const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  NodeAssert.equal(manifest.commit, head.trim());
  NodeAssert.match(manifest.prerequisites.installation, /121C/);
  NodeAssert.deepEqual(NodeFS.readdirSync(extracted).sort(), [
    "agent-demand.ts",
    "agent_capacity_check.py",
    "agent_capacity_fence.py",
    "agent_capacity_hooks.py",
    "agent_capacity_initialize.py",
    "agent_capacity_office.py",
    "agent_capacity_owner.py",
    "agent_capacity_processes.py",
    "agent_capacity_scheduler.py",
    "agent_capacity_supervisor.py",
    "manifest.json",
    "node_modules",
    "office-121c-launch.patch",
    "office_allocator.py",
    "office_launch.py",
    "office_launch_broker.py",
    "publish-agent-capacity.ts",
  ]);
  NodeAssert.match(manifest.prerequisites.stock, /control-plane-agent\.service/);
  NodeAssert.deepEqual(manifest.prerequisites.controller, {
    "Office-1":
      "T3CODE_AGENT_CAPACITY_CONTROLLER=/usr/local/lib/office1-memory/agent_capacity_check.py",
    "Office-2":
      "T3CODE_AGENT_CAPACITY_CONTROLLER=/usr/local/lib/nickpc-memory/agent_capacity_check.py",
  });
  for (const directory of [NodePath.join(output, "linux-owner"), extracted]) {
    for (const name of [
      "agent_capacity_check.py",
      "agent_capacity_office.py",
      "agent_capacity_processes.py",
      "office_allocator.py",
      "office_launch.py",
      "office_launch_broker.py",
    ]) {
      const file = NodePath.join(directory, name);
      const info = NodeFS.lstatSync(file);
      NodeAssert.ok(info.isFile());
      NodeAssert.equal(info.mode & 0o7777, name === "agent_capacity_check.py" ? 0o755 : 0o644);
      NodeAssert.deepEqual(
        NodeFS.readFileSync(file),
        NodeFS.readFileSync(NodePath.join(scripts, name)),
      );
    }
  }
  const entries = NodeFS.readdirSync(extracted, { recursive: true });
  for (const entry of entries) {
    const info = NodeFS.lstatSync(NodePath.join(extracted, entry));
    if (info.isDirectory()) NodeAssert.equal(info.mode & 0o777, 0o755);
    else {
      NodeAssert.ok(info.isFile());
      NodeAssert.ok(entry === "manifest.json" || Object.hasOwn(manifest.files, entry));
    }
  }
  for (const [name, digest] of Object.entries(manifest.files)) {
    const file = NodePath.join(extracted, name);
    if (name !== "agent_capacity_check.py") {
      NodeAssert.equal(NodeFS.lstatSync(file).mode & 0o777, 0o644);
    }
    NodeAssert.equal(
      NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex"),
      digest,
    );
  }
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { buildCapacity } from "./publish-agent-capacity.ts";
        import { office, target } from "../apps/server/scripts/agent-capacity.fixtures.ts";
        const now = Date.now();
        if (buildCapacity(target, office(now), now).state !== "admit") throw Error("fixture failed");
      `,
    ],
    { cwd: extracted },
  );
  NodeFS.rmSync(NodePath.join(output, "linux-owner"), { recursive: true });

  const broker = NodePath.join(scripts, "office_launch_broker.py");
  NodeFS.unlinkSync(broker);
  NodeAssert.throws(run, /office_launch_broker.py/);
  NodeFS.writeFileSync(broker, "changed");
  NodeAssert.throws(run, /differs from/);
  NodeFS.copyFileSync(NodePath.join(root, "apps/server/scripts/office_launch_broker.py"), broker);
  const patched = NodePath.join(effect, "dist/unstable/ai/McpServer.js");
  const original = NodeFS.readFileSync(patched);
  NodeFS.writeFileSync(patched, "unpatched");
  NodeAssert.throws(run, /patch does not apply|patch failed/);
  NodeFS.writeFileSync(patched, original);
  NodeFS.unlinkSync(NodePath.join(effect, "dist/Schema.js"));
  NodeAssert.throws(run, /Schema/);
  NodeFS.rmSync(effect, { recursive: true });
  NodeAssert.throws(run, /node_modules\/effect/);
  NodeAssert.deepEqual(NodeFS.readdirSync(output), []);
}
