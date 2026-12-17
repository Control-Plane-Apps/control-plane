import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";

// The disposable packaging check can also run before the workspace tools are installed.
const { test } = process.env.VITEST ? await import("vite-plus/test") : await import("node:test");

const root = resolve(import.meta.dirname, "..");

test("Linux owner archive is self-contained and rejects incomplete staging", () => {
  // Keep Git discovery at the pinned checkout while isolating every mutable input.
  const fixture = fs.mkdtempSync(join(root, ".vitest-owner-"));
  try {
    checkArchive(fixture);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

function checkArchive(fixture) {
  const scripts = join(fixture, "apps/server/scripts");
  const output = join(fixture, "out");
  const effect = join(fixture, "apps/server/node_modules/effect");
  fs.mkdirSync(output);
  fs.mkdirSync(join(fixture, "scripts"));
  const stageScript = "scripts/stage-linux-owner.mjs";
  fs.copyFileSync(join(root, stageScript), join(fixture, stageScript));
  fs.cpSync(join(root, "apps/server/scripts"), scripts, { recursive: true });
  fs.cpSync(join(root, "patches"), join(fixture, "patches"), { recursive: true });
  fs.copyFileSync(join(root, "pnpm-lock.yaml"), join(fixture, "pnpm-lock.yaml"));
  const localEffect = process.env.OWNER_TEST_EFFECT ?? join(root, "apps/server/node_modules/effect");
  fs.cpSync(fs.realpathSync(localEffect), effect, { recursive: true });

  const run = () =>
    execFileSync(process.execPath, [stageScript, output], { cwd: fixture, stdio: "pipe" });
  run();
  const archive = join(fixture, "owner.tar");
  execFileSync("tar", ["-cf", archive, "-C", output, "linux-owner"]);
  const extracted = join(fixture, "linux-owner");
  execFileSync("tar", ["-xpf", archive, "-C", fixture]);
  const manifest = JSON.parse(fs.readFileSync(join(extracted, "manifest.json"), "utf8"));
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  assert.equal(manifest.commit, head.trim());
  assert.match(manifest.prerequisites.installation, /121C/);
  assert.deepEqual(fs.readdirSync(extracted).sort(), [
    "agent-demand.ts",
    "agent_capacity_office.py",
    "agent_capacity_owner.py",
    "agent_capacity_processes.py",
    "manifest.json",
    "node_modules",
    "office-121c-launch.patch",
    "office_launch.py",
    "office_launch_broker.py",
    "publish-agent-capacity.ts",
  ]);
  const entries = fs.readdirSync(extracted, { recursive: true });
  for (const entry of entries) {
    const info = fs.lstatSync(join(extracted, entry));
    if (info.isDirectory()) assert.equal(info.mode & 0o777, 0o755);
    else {
      assert.ok(info.isFile());
      assert.ok(entry === "manifest.json" || Object.hasOwn(manifest.files, entry));
    }
  }
  for (const [name, digest] of Object.entries(manifest.files)) {
    const file = join(extracted, name);
    assert.equal(fs.lstatSync(file).mode & 0o777, 0o644);
    assert.equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"), digest);
  }
  execFileSync(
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
  fs.rmSync(join(output, "linux-owner"), { recursive: true });

  const broker = join(scripts, "office_launch_broker.py");
  fs.unlinkSync(broker);
  assert.throws(run, /office_launch_broker.py/);
  fs.writeFileSync(broker, "changed");
  assert.throws(run, /differs from/);
  fs.copyFileSync(join(root, "apps/server/scripts/office_launch_broker.py"), broker);
  const patched = join(effect, "dist/unstable/ai/McpServer.js");
  const original = fs.readFileSync(patched);
  fs.writeFileSync(patched, "unpatched");
  assert.throws(run, /patch does not apply|patch failed/);
  fs.writeFileSync(patched, original);
  fs.unlinkSync(join(effect, "dist/Schema.js"));
  assert.throws(run, /Schema/);
  fs.rmSync(effect, { recursive: true });
  assert.throws(run, /node_modules\/effect/);
  assert.deepEqual(fs.readdirSync(output), []);
}
