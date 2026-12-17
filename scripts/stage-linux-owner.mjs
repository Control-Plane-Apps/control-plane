import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const sources = [
  "agent_capacity_fence.py",
  "agent_capacity_hooks.py",
  "agent_capacity_initialize.py",
  "agent_capacity_office.py",
  "agent_capacity_owner.py",
  "agent_capacity_processes.py",
  "agent_capacity_scheduler.py",
  "agent_capacity_supervisor.py",
  "office_launch.py",
  "office_launch_broker.py",
  "office-121c-launch.patch",
  "publish-agent-capacity.ts",
  "agent-demand.ts",
];

const sha256 = (data) => NodeCrypto.createHash("sha256").update(data).digest("hex");

function stageLinuxOwner(repoRoot, output) {
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repoRoot, maxBuffer: 16 * 1024 ** 2 });
  const commit = git("rev-parse", "HEAD").toString().trim();
  function pinned(file) {
    const data = NodeFS.readFileSync(NodePath.join(repoRoot, file));
    if (!data.equals(git("show", `${commit}:${file}`))) {
      throw new Error(`Linux owner input differs from ${commit}: ${file}`);
    }
    return data;
  }

  const effect = NodeFS.realpathSync(NodePath.join(repoRoot, "apps/server/node_modules/effect"));
  const { version, name } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(effect, "package.json"), "utf8"),
  );
  if (name !== "effect" || !/^[\w.-]+$/.test(version))
    throw new Error("Invalid local Effect package");
  const patch = pinned(`patches/effect@${version}.patch`);
  const patchHash = sha256(patch);
  if (!pinned("pnpm-lock.yaml").toString().includes(`  effect@${version}: ${patchHash}\n`)) {
    throw new Error("Effect patch does not match the lockfile");
  }
  // Run outside Git's worktree discovery so apply checks the installed package,
  // even when pnpm's store is nested inside the checkout.
  NodeChildProcess.execFileSync("git", ["apply", "--no-index", "--reverse", "--check"], {
    cwd: effect,
    env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: NodePath.dirname(effect) },
    input: patch,
  });

  const stage = NodeFS.mkdtempSync(NodePath.join(output, ".linux-owner-"));
  const files = {};
  function write(file, data) {
    const target = NodePath.join(stage, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, data, { flag: "wx" });
    NodeFS.chmodSync(target, 0o644);
    files[file] = sha256(data);
  }

  try {
    for (const file of sources) write(file, pinned(`apps/server/scripts/${file}`));
    const runtime = NodeFS.readdirSync(NodePath.join(effect, "dist"), { recursive: true })
      .filter((file) => file.endsWith(".js"))
      .sort();
    for (const file of ["package.json", "LICENSE", ...runtime.map((f) => `dist/${f}`)]) {
      write(`node_modules/effect/${file}`, NodeFS.readFileSync(NodePath.join(effect, file)));
    }
    // Exercise the evaluator's import graph without invoking its publication CLI.
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          const local = new URL("./node_modules/effect/", import.meta.url).href;
          for (const id of ["effect/Clock", "effect/Effect", "effect/Schema"]) {
            if (!import.meta.resolve(id).startsWith(local)) {
              throw new Error("Non-local owner dependency: " + id);
            }
          }
          await import("./publish-agent-capacity.ts");
        `,
      ],
      { cwd: stage },
    );

    const manifest = {
      commit,
      effect: { version, patchHash },
      prerequisites: {
        runtime: "Python 3.12 and Node 24.13.1+ with TypeScript stripping and node:sqlite",
        installation:
          "Trusted root-owned path outside node_modules. Install Office adapter beside commitments.py and broker hook beside patched 121C broker.",
        admission:
          "Service and CPU backing, renewable receipt, policy feed, process registry and measured history",
        publication:
          "Root-owned directory traversable by cpagent. Link agent-capacity.json and agent-capacity.json.sqlite read-only into server state.",
        launch:
          "Route checkout, setup and test through office_launch.py with the Office-1 capacity helper, memcap and broker socket.",
      },
      files,
    };
    write("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
    NodeFS.chmodSync(stage, 0o755);
    for (const entry of NodeFS.readdirSync(stage, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) NodeFS.chmodSync(NodePath.join(entry.parentPath, entry.name), 0o755);
    }
    NodeFS.renameSync(stage, NodePath.join(output, "linux-owner"));
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

stageLinuxOwner(NodePath.resolve(import.meta.dirname, ".."), NodePath.resolve(process.argv[2]));
