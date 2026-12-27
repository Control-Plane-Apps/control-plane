import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const { test } = process.env.VITEST ? await import("vite-plus/test") : await import("node:test");

function fixture(run) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ui-test-"));
  try {
    const cwd = NodePath.join(root, "repo");
    NodeFS.mkdirSync(cwd);
    const git = (...args) =>
      NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q");
    const commit = () =>
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "--allow-empty",
        "-qm",
        "fixture",
      );
    commit();
    const base = git("rev-parse", "HEAD");
    NodeFS.mkdirSync(NodePath.join(cwd, "apps/web/src"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, "apps/web/src/Sidebar.tsx"), "export default 1;");
    git("add", ".");
    commit();
    const revision = git("rev-parse", "HEAD");
    const dist = NodePath.join(root, "dist");
    NodeFS.mkdirSync(NodePath.join(dist, "assets"), { recursive: true });
    const asset = NodePath.join(dist, "assets/main.js");
    NodeFS.writeFileSync(asset, "console.log(1)");
    NodeFS.writeFileSync(
      NodePath.join(dist, "index.html"),
      '<script src="/__ui/' + revision + '/assets/main.js"></script>',
    );
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
    const pin = NodePath.join(root, "pin.pem");
    NodeFS.writeFileSync(pin, publicKey.export({ type: "spki", format: "pem" }));
    const invoke = (script, ...args) =>
      NodeChildProcess.execFileSync(
        process.execPath,
        [script, ...args],
        {
          cwd,
          stdio: "pipe",
          input: privateKey.export({ type: "pkcs8", format: "pem" }),
          encoding: "utf8",
        },
      );
    const cli = (...args) => invoke(NodePath.join(import.meta.dirname, "build-desktop-ui.mjs"), ...args);
    const inspect = () => JSON.parse(cli("inspect", base, dist));
    const receipt = { ...inspect(), passed: true, shell: "0.0.126", server: "0.0.126", bridge: 1 };
    const output = NodePath.join(root, "bundle");
    const sign = (changes = {}, sequence = "2") => {
      const input = NodePath.join(root, "receipt.json");
      NodeFS.writeFileSync(input, JSON.stringify({ ...receipt, ...changes }));
      cli("sign", input, dist, output, sequence, pin);
    };
    run({ sign, inspect, revision, output, publicKey, pin, asset, git, cwd, commit, dist, cli, root, invoke });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

test("signs exact manifest and all staged files for the tested combination", () =>
  fixture(({ sign, revision, output, publicKey }) => {
    sign();
    const bytes = NodeFS.readFileSync(NodePath.join(output, "manifest.json"));
    const signature = NodeFS.readFileSync(NodePath.join(output, "manifest.sig"), "utf8");
    NodeAssert.ok(NodeCrypto.verify(null, bytes, publicKey, Buffer.from(signature, "base64")));
    const manifest = JSON.parse(bytes);
    NodeAssert.deepEqual(manifest, {
      channel: "stable",
      revision,
      sequence: 2,
      compatibility: [{ shell: "0.0.126", server: "0.0.126", bridge: 1 }],
      files: ["assets/main.js", "index.html"].map((path) => {
        const content = NodeFS.readFileSync(NodePath.join(output, "client", path));
        return {
          path,
          size: content.length,
          sha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
        };
      }),
    });
    NodeAssert.throws(() => sign({}, "3"));
    NodeAssert.deepEqual(NodeFS.readFileSync(NodePath.join(output, "manifest.json")), bytes);
  }));

test("stages an independently versioned service only for the tested tuple", () =>
  fixture(({ sign, output, pin, revision }) => {
    sign({ server: "0.0.125" });
    const root = NodePath.join(NodePath.dirname(output), "desktop-ui");
    const stage = (...versions) =>
      NodeChildProcess.execFileSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "stage-desktop-ui.mjs"), output, root, "0.0.126", pin, ...versions],
        { stdio: "pipe", encoding: "utf8" },
      );
    NodeAssert.throws(() => stage(), /Invalid UI bundle/);
    NodeAssert.throws(() => stage("unknown"), /Invalid UI bundle/);
    NodeAssert.throws(() => stage("0.0.124"), /Invalid UI bundle/);
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(root, "candidate.json")));
    NodeAssert.equal(stage("0.0.125").trim(), revision);
  }));

test("rejects unknown compatibility, stale evidence, wrong keys and changed bytes", () =>
  fixture(({ sign, output, pin, asset }) => {
    for (const change of [
      { passed: false },
      { server: "unknown" },
      { server: null },
      { bridge: 2 },
      { revision: "a".repeat(40) },
    ]) {
      NodeAssert.throws(() => sign(change), /Unknown UI compatibility|Untested UI/);
    }
    NodeAssert.throws(() => sign({}, "0"), /Invalid sequence/);
    NodeFS.writeFileSync(
      pin,
      NodeCrypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }),
    );
    NodeAssert.throws(() => sign(), /does not match/);
    NodeFS.writeFileSync(asset, "changed");
    NodeAssert.throws(() => sign(), /Untested UI/);
    NodeAssert.ok(!NodeFS.existsSync(output));
  }));

test("rejects missing assets, links and unpinned builds", () =>
  fixture(({ inspect, asset, dist }) => {
    NodeFS.rmSync(asset);
    NodeAssert.throws(inspect, /Missing or unpinned/);
    NodeFS.symlinkSync("../index.html", asset);
    NodeAssert.throws(inspect, /regular UI asset/);
    NodeFS.rmSync(asset);
    NodeFS.writeFileSync(NodePath.join(dist, "index.html"), '<script src="/wrong.js"></script>');
    NodeAssert.throws(inspect, /Missing or unpinned/);
  }));

test("mixed changes and uncommitted inputs cannot use the UI feed", () =>
  fixture(({ inspect, cwd, git, commit }) => {
    NodeFS.writeFileSync(NodePath.join(cwd, "pnpm-lock.yaml"), "changed");
    NodeAssert.throws(inspect, /Dirty checkout/);
    git("add", ".");
    commit();
    NodeAssert.throws(inspect, /Ineligible UI change/);
  }));

test("stages verified bytes before replacing the pointer and resumes interrupted placement", () =>
  fixture(({ sign, revision, output, pin, dist }) => {
    NodeFS.mkdirSync(NodePath.join(dist, ".vite"));
    NodeFS.writeFileSync(NodePath.join(dist, ".vite/manifest.json"), "{}");
    sign();
    const root = NodePath.join(NodePath.dirname(output), "desktop-ui");
    const pointer = NodePath.join(root, "candidate.json");
    const stage = () =>
      NodeChildProcess.execFileSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "stage-desktop-ui.mjs"), output, root, "0.0.126", pin],
        { stdio: "pipe" },
      );
    NodeFS.mkdirSync(root);
    const previous = JSON.stringify({ revision: "a".repeat(40) });
    NodeFS.writeFileSync(pointer, previous);
    const asset = NodePath.join(output, "client/assets/main.js");
    const bytes = NodeFS.readFileSync(asset);
    NodeFS.unlinkSync(asset);
    NodeAssert.throws(stage);
    NodeAssert.equal(NodeFS.readFileSync(pointer, "utf8"), previous);
    NodeFS.writeFileSync(asset, bytes);
    stage();
    const installed = NodePath.join(root, "revisions", revision, "client/assets/main.js");
    NodeAssert.deepEqual(NodeFS.readFileSync(installed), bytes);
    NodeFS.writeFileSync(pointer, previous);
    stage();
    NodeAssert.deepEqual(JSON.parse(NodeFS.readFileSync(pointer, "utf8")), { revision });
    NodeFS.writeFileSync(pointer, previous);
    NodeFS.writeFileSync(installed, "corrupt");
    NodeAssert.throws(stage);
    NodeAssert.equal(NodeFS.readFileSync(pointer, "utf8"), previous);
  }));

// The transport and host probe run only against a temporary checkout. They
// have no signing authority outside this fixture.
function jobFixture(run) {
  fixture(({ inspect, root, invoke, dist, pin }) => {
    const path = (name) => NodePath.join(root, name);
    const write = (name, content) => NodeFS.writeFileSync(path(name), content);
    const adapter = `
      import { execFileSync } from "node:child_process";
      const call = (file) => (directory, request) => JSON.parse(execFileSync(process.execPath,
        [directory + "/" + file], { input: JSON.stringify(request), encoding: "utf8" }));
    `;
    const common = adapter + `
      import * as fs from "node:fs";
      import * as path from "node:path";
      const file = name => path.join(import.meta.dirname, name);
      const scope = JSON.parse(fs.readFileSync(file("ui-scope.json")));
      const request = JSON.parse(fs.readFileSync(0));
      const host = scope.hosts.find(h => h.id === request.host);
      const mode = fs.readFileSync(file(host.id + ".mode"), "utf8");
      const result = {
        shell: "0.0.140", server: "0.0.139", bridge: 1, host: host.id,
        serviceId: host.serviceId, current: host.rollback, authorized: true, held: false,
        stopped: false, rendered: true, authenticated: true, bridgeRoundTrip: true,
        revision: scope.revision, filesSha256: scope.filesSha256, manifest: request.manifest,
      };
    `;
    write("probe.mjs", common + `
      if (request.action === "inspect") {
        if (["active", "forged", "revoked", "paused", "replaced", "unauthenticated"].includes(mode))
          result.current = scope.revision;
        if (mode === "unauthenticated") result.authenticated = false;
        if (["revoked", "paused", "replaced"].includes(mode)) {
          const marker = file(host.id + mode);
          if (fs.existsSync(marker)) {
            if (mode === "revoked") result.authorized = false;
            if (mode === "paused") result.held = true;
            if (mode === "replaced") result.server = "0.0.140";
          }
          fs.writeFileSync(marker, request.nonce);
        }
        if (mode === "rolled-back") result.quarantined = true;
      }
      if (request.action === "validate") {
        if (mode === "wrong-version") result.server = "0.0.140";
        if (mode === "tamper") fs.appendFileSync(path.join(request.dist, "assets/main.js"), "changed");
      }
      if (mode === "changed" && fs.existsSync(path.join(host.root, "revisions", scope.revision)))
        result.serviceId = "replacement";
      console.log(JSON.stringify(result));
    `);
    const moduleUrl = new URL("./lib/desktop-ui-job.mjs", import.meta.url).href;
    write("transport.mjs", common + `
      import { proofBytes, receiveDesktopUi, observeDesktopUi } from ${JSON.stringify(moduleUrl)};
      import { sign } from "node:crypto";
      if (request.action === "validate") {
        const dist = file(host.id + ".validation");
        fs.cpSync(request.dist, dist, {recursive: true});
        Object.assign(result, await observeDesktopUi(request, dist, host.root, import.meta.dirname, call("probe.mjs")));
        if (mode === "failed") result.bridgeRoundTrip = false;
      } else if (request.action === "stage") {
        fs.appendFileSync(file("attempts"), host.id);
        Object.assign(result, await receiveDesktopUi(request, request.bundle, host.root, import.meta.dirname, call("probe.mjs")));
        if (mode === "lost") process.exit(1);
      } else {
        if (["active", "rolled-back", "revoked", "paused", "replaced", "unauthenticated"].includes(mode)) {
          const active = mode !== "rolled-back" ? {revision: scope.revision, sequence: scope.sequence} : null;
          fs.writeFileSync(path.join(host.root, "selection.json"),
            JSON.stringify({highest: scope.sequence, active, previous: null}));
        }
        if (mode === "ready" && fs.existsSync(path.join(host.root, "candidate.json")))
          result.status = "missing";
        else Object.assign(result, await observeDesktopUi(request, null, host.root, import.meta.dirname, call("probe.mjs")));
        if (mode === "unknown") result.server = null;
        if (mode === "held") result.held = true;
      }
      const signature = sign(null, proofBytes(request, result), fs.readFileSync(file(host.id + ".pem")));
      if (mode === "forged" && request.action === "inspect") signature[0] ^= 1;
      console.log(JSON.stringify({result, signature: signature.toString("base64")}));
    `);
    const hosts = ["a", "b"].map((id) => {
      const keys = NodeCrypto.generateKeyPairSync("ed25519");
      write(id + ".pem", keys.privateKey.export({ type: "pkcs8", format: "pem" }));
      return {
        id, root: path(id), serviceId: id + "-service", rollback: "bundled",
        publicKey: keys.publicKey.export({ type: "spki", format: "pem" }),
      };
    });
    write("ui-scope.json", JSON.stringify({
      ...inspect(), approval: "fixture", shell: "0.0.140", server: "0.0.139", bridge: 1,
      sequence: 7, pin: NodeFS.readFileSync(pin, "utf8"), hosts,
    }));
    write("runner.mjs", adapter + `
      import { runDesktopUi } from ${JSON.stringify(moduleUrl)};
      const results = await runDesktopUi(import.meta.dirname, process.argv[2], undefined,
        call("transport.mjs"));
      console.log(JSON.stringify(results));
    `);
    const execute = (a, b) => {
      write("a.mode", a);
      write("b.mode", b);
      try {
        return JSON.parse(invoke(path("runner.mjs"), dist)).map((item) => item.status);
      } catch (error) {
        if (!error.stdout) throw error;
        return JSON.parse(error.stdout).map((item) => item.status);
      }
    };
    run({ execute, path, write });
  });
}

test("resumes lost replies by observation and verifies independent activation and rollback", () =>
  jobFixture(({ execute, path }) => {
    NodeAssert.deepEqual(execute("lost", "ready"), ["blocked", "staged"]);
    NodeAssert.deepEqual(execute("ready", "active"), ["blocked", "active"]);
    NodeAssert.deepEqual(execute("staged", "forged"), ["staged", "blocked"]);
    NodeAssert.deepEqual(execute("active", "rolled-back"), ["active", "rolled-back"]);
    NodeAssert.equal(NodeFS.readFileSync(path("attempts"), "utf8").split("").sort().join(""), "ab");
  }));

test("rejects failed validation, unknown service, holds and a change just before promotion", () =>
  jobFixture(({ execute, path, write }) => {
    NodeAssert.throws(() => execute("failed", "ready"), /UI compatibility failed/);
    NodeAssert.ok(!NodeFS.existsSync(path("ui-bundle")));
    NodeAssert.deepEqual(execute("unknown", "held"), ["blocked", "blocked"]);
    NodeAssert.ok(!NodeFS.existsSync(path("attempts")));
    NodeAssert.deepEqual(execute("changed", "ready"), ["blocked", "staged"]);
    NodeAssert.ok(!NodeFS.existsSync(path("a/candidate.json")));
    NodeAssert.ok(NodeFS.existsSync(path("b/candidate.json")));
    write("STOP", "");
    NodeAssert.throws(() => execute("ready", "active"), /stopped/);
    NodeFS.unlinkSync(path("STOP"));
    NodeAssert.throws(() => execute("ready", "active"), /stopped/);
  }));

test("checks transferred assets after validation and rejects mismatched measured versions", () =>
  jobFixture(({execute, path}) => {
    NodeAssert.throws(() => execute("tamper", "wrong-version"), /No verified UI compatibility runner/);
    NodeAssert.ok(!NodeFS.existsSync(path("ui-bundle")));
    NodeAssert.ok(!NodeFS.existsSync(path("attempts")));
  }));

test("rechecks permission, holds and service after health and requires authentication", () =>
  jobFixture(({execute, path}) => {
    NodeAssert.deepEqual(execute("ready", "ready"), ["staged", "staged"]);
    NodeAssert.deepEqual(execute("revoked", "paused"), ["blocked", "blocked"]);
    NodeAssert.deepEqual(execute("replaced", "unauthenticated"), ["blocked", "blocked"]);
    NodeAssert.deepEqual(execute("active", "active"), ["active", "active"]);
    NodeAssert.equal(NodeFS.readFileSync(path("attempts"), "utf8").length, 2);
  }));

test("mounted UI delivery authenticates both peers, the live service and separate shell evidence", async () => {
  const { serveControl, contact } = await import("../packages/shared/src/independentService.ts");
  const { deliverUi, serveUi, probeUi } = await import("./lib/desktop-ui-transport.mjs");
  const { proofBytes } = await import("./lib/desktop-ui-job.mjs");
  const { measureAssets } = await import("./build-desktop-ui.mjs");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ui-wire-"));
  const dir = (name) => {
    const path = NodePath.join(root, name);
    NodeFS.mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const write = (where, name, value) =>
    NodeFS.writeFileSync(NodePath.join(where, name), value, { mode: 0o600 });
  const controller = dir("controller");
  const destination = dir("destination");
  const serviceRoot = dir("service");
  const pair = () => NodeCrypto.generateKeyPairSync("ed25519");
  const pub = (key) => key.publicKey.export({ type: "spki", format: "pem" });
  const secret = (key) => key.privateKey.export({ type: "pkcs8", format: "pem" });
  const sign = (key, bytes) => NodeCrypto.sign(null, bytes, key.privateKey).toString("base64");
  const start = async () => {
    const server = await serveControl(serviceRoot, {
      appId: "fixture", host: "127.0.0.1", port: 9999,
      tailscaleServeEnabled: false, tailscaleServePort: 0,
    }, "0.0.139", {});
    server.markReady();
    return server;
  };
  const stop = new AbortController();
  let receiver;
  let server;
  try {
    server = await start();
    const authority = pair(), agent = pair(), shell = pair(), release = pair();
    const revision = "a".repeat(40);
    const bundle = dir("bundle");
    const dist = dir("bundle/client");
    write(dist, "index.html", '<script src="/__ui/' + revision + '/main.js"></script>');
    write(dist, "main.js", "console.log(1)");
    const { files, filesSha256 } = measureAssets(revision, dist);
    const tuple = { shell: "0.0.140", server: "0.0.139", bridge: 1 };
    const manifest = Buffer.from(JSON.stringify({
      channel: "stable", revision, sequence: 3, compatibility: [tuple], files,
    }));
    write(bundle, "manifest.json", manifest);
    write(bundle, "manifest.sig", sign(release, manifest));
    const host = {
      id: "fixture", root: dir("desktop"), inbox: dir("inbox"), serviceRoot,
      serviceId: (await contact(serviceRoot)).generation, rollback: "bundled",
      publicKey: pub(agent), evidenceKey: pub(shell),
    };
    const raw = JSON.stringify({
      ...tuple, approval: "fixture", revision, sequence: 3, filesSha256,
      pin: pub(release), controllerKey: pub(authority), hosts: [host],
    });
    const digest = (value) => NodeCrypto.createHash("sha256").update(value).digest("hex");
    const scopeId = digest(raw);
    for (const path of [controller, destination]) write(path, "ui-scope.json", raw);
    write(destination, "host-id", host.id);
    write(destination, "permission", scopeId);
    write(destination, "host.pem", secret(agent));
    const evidence = (kind, overrides = {}, key = shell) => {
      const data = {
        ...tuple, scopeId, host: host.id, serviceId: host.serviceId, revision,
        current: kind === "validation" ? revision : host.rollback, filesSha256,
        authenticated: true, rendered: true, bridgeRoundTrip: true, at: Date.now(), ...overrides,
      };
      const signature = sign(key, Buffer.from(JSON.stringify(["desktop-ui-" + kind + "-v1", data])));
      write(destination, kind + ".json", JSON.stringify({ data, signature }));
    };
    const request = (action) => ({
      scopeId, host: host.id, action, nonce: NodeCrypto.randomUUID(),
      ...(action === "validate" ? { dist } : { bundle, manifest: digest(manifest) }),
    });
    await NodeAssert.rejects(deliverUi(controller, request("validate")));
    write(controller, "controller.pem", secret(authority));
    await NodeAssert.rejects(probeUi(destination, request("validate")));
    evidence("validation", {}, agent);
    await NodeAssert.rejects(probeUi(destination, request("validate")), /Invalid or expired/);
    evidence("validation", { at: 1 });
    await NodeAssert.rejects(probeUi(destination, request("validate")), /Invalid or expired/);
    evidence("validation");
    receiver = serveUi(destination, stop.signal);
    const send = async (action) => {
      const input = request(action);
      const { result, signature } = await deliverUi(controller, input);
      NodeAssert.ok(NodeCrypto.verify(null, proofBytes(input, result), agent.publicKey,
        Buffer.from(signature, "base64")));
      return result;
    };
    NodeAssert.equal((await send("validate")).filesSha256, filesSha256);
    evidence("observation");
    NodeAssert.equal((await send("inspect")).status, "missing");
    evidence("observation");
    NodeAssert.equal((await send("stage")).status, "staged");
    evidence("observation");
    NodeAssert.equal((await send("inspect")).status, "staged");
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(host.root, "selection.json")));
    NodeAssert.ok((await deliverUi(controller, request("stage"))).error);
    write(destination, "permission", "");
    await NodeAssert.rejects(probeUi(destination, request("inspect")), /authorization/);
    write(destination, "permission", scopeId);
    server.close();
    server = await start();
    await NodeAssert.rejects(probeUi(destination, request("inspect")), /service is unavailable or changed/);
  } finally {
    stop.abort();
    await receiver;
    server?.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
