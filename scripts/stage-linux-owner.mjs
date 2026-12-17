import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";

const sources = [
  "agent_capacity_owner.py",
  "agent_capacity_office.py",
  "agent_capacity_processes.py",
  "office_launch.py",
  "office_launch_broker.py",
  "office-121c-launch.patch",
  "publish-agent-capacity.ts",
  "agent-demand.ts",
];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function stageLinuxOwner(repoRoot, output) {
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, maxBuffer: 16 * 1024 ** 2 });
  const commit = git("rev-parse", "HEAD").toString().trim();
  function pinned(file) {
    const data = fs.readFileSync(join(repoRoot, file));
    if (!data.equals(git("show", `${commit}:${file}`))) {
      throw new Error(`Linux owner input differs from ${commit}: ${file}`);
    }
    return data;
  }

  const effect = fs.realpathSync(join(repoRoot, "apps/server/node_modules/effect"));
  const { version, name } = JSON.parse(fs.readFileSync(join(effect, "package.json"), "utf8"));
  if (name !== "effect" || !/^[\w.-]+$/.test(version)) throw new Error("Invalid local Effect package");
  const patch = pinned(`patches/effect@${version}.patch`);
  const patchHash = sha256(patch);
  if (!pinned("pnpm-lock.yaml").toString().includes(`  effect@${version}: ${patchHash}\n`)) {
    throw new Error("Effect patch does not match the lockfile");
  }
  // Run outside Git's worktree discovery so apply checks the installed package,
  // even when pnpm's store is nested inside the checkout.
  execFileSync("git", ["apply", "--no-index", "--reverse", "--check"], {
    cwd: effect,
    env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: dirname(effect) },
    input: patch,
  });

  const stage = fs.mkdtempSync(join(output, ".linux-owner-"));
  const files = {};
  function write(file, data) {
    const target = join(stage, file);
    fs.mkdirSync(dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: "wx" });
    fs.chmodSync(target, 0o644);
    files[file] = sha256(data);
  }

  try {
    for (const file of sources) write(file, pinned(`apps/server/scripts/${file}`));
    const runtime = fs
      .readdirSync(join(effect, "dist"), { recursive: true })
      .filter((file) => file.endsWith(".js"))
      .sort();
    for (const file of ["package.json", "LICENSE", ...runtime.map((f) => `dist/${f}`)]) {
      write(`node_modules/effect/${file}`, fs.readFileSync(join(effect, file)));
    }
    // Exercise the evaluator's import graph without invoking its publication CLI.
    execFileSync(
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
    fs.chmodSync(stage, 0o755);
    for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) fs.chmodSync(join(entry.parentPath, entry.name), 0o755);
    }
    fs.renameSync(stage, join(output, "linux-owner"));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

stageLinuxOwner(resolve(import.meta.dirname, ".."), resolve(process.argv[2]));
