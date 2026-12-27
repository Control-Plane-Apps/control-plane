// @effect-diagnostics nodeBuiltinImport:off - Isolated supervisor process test.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { forkDesktopReleaseAssetNames } from "./fork-desktop-version.ts";
import { measureInputs } from "./lib/release-command-transport.ts";
import { FORK_GITHUB_REPOSITORY } from "./lib/fork-identity.ts";

it("runs the standard command once through preparation and rejects changed inputs on resume", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-cli-"));
  try {
    const version = "0.0.140";
    const cwd = NodePath.join(home, "source");
    const directory = NodePath.join(
      home,
      ".control-plane-releases",
      FORK_GITHUB_REPOSITORY,
      version,
    );
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.mkdirSync(cwd);
    const env = {
      HOME: home,
      PATH: home + NodePath.delimiter + process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    git("init", "--quiet");
    for (const pkg of ["apps/server", "apps/desktop", "apps/web", "packages/contracts"]) {
      NodeFS.mkdirSync(NodePath.join(cwd, pkg), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cwd, pkg, "package.json"), JSON.stringify({ version }));
    }
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const commit = git("rev-parse", "HEAD");
    const testedTree = git("rev-parse", "HEAD^{tree}");
    const keys = NodeCrypto.generateKeyPairSync("ed25519");
    const command = NodePath.join(home, "driver");
    const config = NodePath.join(home, "toolchain");
    NodeFS.writeFileSync(config, "original");
    NodeFS.writeFileSync(NodePath.join(home, "gh"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    NodeFS.writeFileSync(
      NodePath.join(home, "fixture.pem"),
      keys.privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    NodeFS.writeFileSync(
      command,
      `#!/usr/bin/env node
const fs = require("node:fs");
const {request, method, args} = JSON.parse(fs.readFileSync(0));
const {action, scope, acquisition, phase} = request;
const home = process.env.HOME;
fs.appendFileSync(home + "/events", method + " " + phase + " " + action + "\\n");
let reply;
if (method === "capacity") {
  reply = {acquisition, status:phase === "upload" && action === "acquire" ? "uncertain" : "done",reason:"publication disabled"};
} else if (method === "sign") {
  reply = require("node:crypto").sign(null, Buffer.from(args[0],"base64"),fs.readFileSync(home + "/fixture.pem")).toString("base64");
} else if (method === "prepare") {
  if (action === "inspect") reply = {status:"missing"};
  else {
    if (fs.existsSync(home + "/mutate")) fs.writeFileSync(home + "/toolchain","modified");
    reply = {status:"done",evidence:"fixture",checks:{accepted:true,base:scope.base,testedTree:scope.testedTree,tests:"ok",typecheck:"ok",lint:"ok",comparison:"ok"},
      build:{commit:scope.commit, signed:true, packaged:true, notarized:true, stapled:true, packagingMs:1, notarizationMs:2, assets:[{name:"dummy"}]}};
  }
} else process.exit(1);
process.stdout.write(JSON.stringify(reply));
`,
      { mode: 0o700 },
    );
    const supervisor = { command, inputs: [config] };
    const scope = {
      version,
      commit,
      testedTree,
      base: commit,
      supervisor,
      notes: "fixture",
      recovery: "restore",
      approval: "synthetic",
      destinations: ["mac"],
      linux: false,
      adapter: NodePath.join(import.meta.dirname, "release-adapter.ts"),
      hosts: [
        {
          host: "mac",
          role: "mini",
          installed: "0.0.139",
          platform: "darwin",
          arch: "arm64",
          runtime: "24",
          nativeModules: "abi",
          systemLibraries: "mac",
        },
      ],
      independent: {
        approvedAtMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        inputsSha256: measureInputs(supervisor, cwd),
        publicKey: keys.publicKey.export({ type: "spki", format: "pem" }),
      },
      peaks: Object.fromEntries(
        ["checks", "build", "prepareLinux", "upload", "verify", "distribute", "install"].map(
          (k) => [k, { bytes: 1, millicores: 1 }],
        ),
      ),
    };
    NodeFS.writeFileSync(NodePath.join(directory, "scope.json"), JSON.stringify(scope));
    const run = (args = ["--job", directory]) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "release-fork-desktop.ts"), ...args],
        { cwd, env, encoding: "utf8", timeout: 30000 },
      );
    const events = () => NodeFS.readFileSync(NodePath.join(home, "events"), "utf8");
    NodeFS.writeFileSync(NodePath.join(home, "mutate"), "");
    expect(run().stderr).toContain("Measured release inputs changed");
    expect(events()).not.toContain("sign ");
    NodeFS.unlinkSync(NodePath.join(home, "mutate"));
    NodeFS.writeFileSync(config, "original");
    expect(run(["--release-version", version]).stderr).toContain("publication disabled");
    const prepared = events();
    expect(prepared.match(/^sign /gm)).toHaveLength(2);
    NodeFS.writeFileSync(config, "altered");
    expect(run().stderr).toContain("Measured release inputs changed");
    expect(events()).toBe(prepared);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}, 90000);

it("journals prebuilt publication and never retries an uncertain draft creation", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prebuilt-cli-"));
  try {
    const version = "0.0.140";
    const scripts = NodePath.join(home, "scripts");
    const entry = NodePath.join(scripts, "release-fork-desktop.ts");
    NodeFS.mkdirSync(scripts);
    NodeFS.copyFileSync(NodePath.join(import.meta.dirname, "release-fork-desktop.ts"), entry);
    for (const name of [
      "lib",
      "node_modules",
      "package.json",
      "release-job.ts",
      "fork-desktop-version.ts",
      "update-release-package-versions.ts",
    ]) {
      NodeFS.symlinkSync(NodePath.join(import.meta.dirname, name), NodePath.join(scripts, name));
    }
    for (const pkg of ["apps/server", "apps/desktop", "apps/web", "packages/contracts"]) {
      NodeFS.mkdirSync(NodePath.join(home, pkg), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(home, pkg, "package.json"), JSON.stringify({ version }));
    }
    const output = NodePath.join(home, "release");
    NodeFS.mkdirSync(output);
    const names = forkDesktopReleaseAssetNames(version);
    for (const name of names) NodeFS.writeFileSync(NodePath.join(output, name), name);
    const files = names
      .slice(0, 2)
      .map((name) =>
        [
          "  - url: " + name,
          "    size: " + name.length,
          "    sha512: " + NodeCrypto.createHash("sha512").update(name).digest("base64"),
        ].join("\n"),
      );
    NodeFS.writeFileSync(
      NodePath.join(output, "latest-mac.yml"),
      ["version: " + version, "releaseDate: today", "files:", ...files].join("\n"),
    );
    NodeFS.writeFileSync(
      NodePath.join(home, "git"),
      '#!/bin/sh\ncase "$1" in rev-parse) echo fixture;; ls-remote) exit 0;; *) exit 99;; esac\n',
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(home, "gh"),
      `#!/bin/sh
echo "$2" >> "$HOME/events"
case "$2" in list) echo '[]';; create) exit 42;; *) exit 99;; esac
`,
      { mode: 0o700 },
    );
    const run = (...args: string[]) =>
      NodeChildProcess.spawnSync(process.execPath, [entry, ...args], {
        cwd: home,
        env: { HOME: home, PATH: home },
        encoding: "utf8",
        timeout: 10000,
      });
    const args = ["--release-version", version, "--skip-build"];
    const events = NodePath.join(home, "events");
    expect(run("--release-version", version, "--bump-only", "--skip-github").status).toBe(0);
    expect(run(...args, "--skip-github").status).toBe(0);
    expect(run("--skip-build").status).toBe(1);
    expect(run("--job", home, ...args).status).toBe(1);
    expect(run("--release-version", version).status).toBe(1);
    expect(NodeFS.existsSync(events)).toBe(false);
    expect(run(...args).status).toBe(1);
    const retry = run(...args);
    expect(retry.status).toBe(1);
    expect(retry.stdout + retry.stderr).toContain("Uncertain or missing remote outcome: create");
    expect(NodeFS.readFileSync(events, "utf8").match(/^create$/gm)).toHaveLength(1);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}, 90000);
