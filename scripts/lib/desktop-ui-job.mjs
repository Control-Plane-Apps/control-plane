// Trusted transport receives one JSON request on stdin. validate runs the exact
// dist in an isolated shell against the running service and exercises bridge,
// render and authenticated connection. stage transfers bundle and invokes
// stage-desktop-ui.mjs receive BUNDLE ROOT POLICY_DIR on the destination.
// inspect is read-only, including after a lost stage reply. The host signs
// proofBytes only after observing the result. No credentials travel in JSON.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { withJournal } from "./release-journal.ts";

const digest = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const read = (dir, name) => NodeFS.readFileSync(NodePath.join(dir, name));
const equal = NodeUtil.isDeepStrictEqual;
const release = /^\d+\.\d+\.\d+$/;
const sha = /^[0-9a-f]{64}$/;

export function proofBytes(request, result) {
  return Buffer.from(JSON.stringify(["control-plane-desktop-ui-v1", request, result]));
}

function policy(directory) {
  const file = NodePath.join(directory, "ui-scope.json");
  const raw = NodeFS.readFileSync(file, "utf8");
  const scope = JSON.parse(raw);
  const { approval, revision, filesSha256, sequence, shell, server, bridge, hosts } = scope;
  if (
    typeof approval !== "string" || !approval.trim() ||
    typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision) ||
    typeof filesSha256 !== "string" || !sha.test(filesSha256) ||
    !Number.isSafeInteger(sequence) || sequence < 1 ||
    typeof shell !== "string" || typeof server !== "string" || !release.test(shell) || !release.test(server) || bridge !== 1 ||
    !Array.isArray(hosts) || !hosts.length ||
    new Set(hosts.map((host) => host.id)).size !== hosts.length ||
    hosts.some((host) => typeof host.id !== "string" || !/^[\w.-]+$/.test(host.id) ||
      typeof host.serviceId !== "string" || !host.serviceId || typeof host.rollback !== "string" ||
      !host.rollback || NodeCrypto.createPublicKey(host.publicKey).asymmetricKeyType !== "ed25519") ||
    NodeCrypto.createPublicKey(scope.pin).asymmetricKeyType !== "ed25519"
  ) throw Error("Invalid UI approval");
  function guard() {
    if (NodeFS.readFileSync(file, "utf8") !== raw ||
      ["STOP", "HOLD"].some((name) => NodeFS.existsSync(NodePath.join(directory, name))))
      throw Error("UI release stopped, held or changed");
  }
  return { scope, raw, file, guard, scopeId: digest(raw) };
}

function checkLive(scope, host, result) {
  if (result.host !== host.id || result.authorized !== true || result.stopped !== false || result.held !== false ||
    result.shell !== scope.shell || result.server !== scope.server ||
    result.bridge !== scope.bridge || result.serviceId !== host.serviceId)
    throw Error("UI permission, hold or running service changed");
}

function command({ path, sha256 }, request) {
  if (!NodePath.isAbsolute(path) || digest(NodeFS.readFileSync(path)) !== sha256)
    throw Error("Unapproved UI adapter");
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(path, [], { timeout: 300_000 }, (error, stdout) => {
      if (error) return reject(Error("UI adapter failed"));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(Error("Invalid UI adapter response"));
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(request));
  });
}

function checkManifest(scope, bundle) {
  const bytes = read(bundle, "manifest.json");
  const manifest = JSON.parse(bytes);
  const { shell, server, bridge, revision, sequence } = scope;
  if (!NodeCrypto.verify(null, bytes, scope.pin, Buffer.from(read(bundle, "manifest.sig").toString(), "base64")) ||
    manifest.channel !== "stable" || manifest.revision !== revision || manifest.sequence !== sequence ||
    !equal(manifest.compatibility, [{ shell, server, bridge }]) ||
    digest(JSON.stringify(manifest.files)) !== scope.filesSha256)
    throw Error("Unexpected signed UI artifact");
  return digest(bytes);
}

// Local policy is provisioned independently of the incoming bundle. Its probe
// checks live authority (including controller STOP/HOLD), identity and service
// generation. Recheck after copying and verifying, immediately before rename.
// observe DIST ROOT POLICY_DIR validates a transferred dist through the pinned
// host smoke probe. For inspect, DIST is unused. The transport signs this
// response with its host key after checking the request nonce and authority.
export async function observeDesktopUi(request, dist, root, directory) {
  const { scope, scopeId, guard } = policy(directory);
  const host = scope.hosts.find(({ id }) => id === request.host);
  if (!host || request.scopeId !== scopeId || host.root !== NodePath.resolve(root) ||
    !["validate", "inspect"].includes(request.action))
    throw Error("Invalid UI observation");
  guard();
  const { measureAssets } = await import("../build-desktop-ui.mjs");
  const verifyAssets = () => {
    if (measureAssets(scope.revision, dist).filesSha256 !== scope.filesSha256)
      throw Error("Unapproved compatibility assets");
  };
  if (request.action === "validate") verifyAssets();
  const live = await command(host.probe, request.action === "validate" ?
    { ...request, dist: NodePath.resolve(dist) } : request);
  checkLive(scope, host, live);
  guard();
  const { revision, sequence, filesSha256 } = scope;
  if (request.action === "validate") {
    verifyAssets();
    if (live.revision !== revision || live.filesSha256 !== filesSha256 ||
      live.rendered !== true || live.authenticated !== true || live.bridgeRoundTrip !== true)
      throw Error("UI compatibility failed");
    return live;
  }
  const { openLoader } = await import("../stage-desktop-ui.mjs");
  const loader = await openLoader(root, scope.shell, scope.pin, scope.server);
  if (!loader || (loader.current()?.revision ?? "bundled") !== live.current)
    throw Error("Running UI differs from saved selection");
  const target = NodePath.join(root, "revisions", revision);
  if (!NodeFS.existsSync(target)) {
    if (live.current !== host.rollback || (await loader.candidate())) throw Error("Another UI is pending");
    return { ...live, status: "missing" };
  }
  const manifest = checkManifest(scope, target);
  if (manifest !== request.manifest || !(await loader.load(revision)))
    throw Error("Unverified installed UI");
  let status;
  if (live.current === revision) status = "active";
  else if (live.current === host.rollback && (await loader.candidate())?.revision === revision)
    status = "staged";
  else if (live.current === host.rollback && live.quarantined === true &&
    JSON.parse(read(root, "selection.json")).highest === sequence)
    status = "rolled-back";
  else throw Error("Uncertain UI selection");
  guard();
  return { ...live, revision, manifest, status };
}

export async function receiveDesktopUi(request, bundle, root, directory) {
  const { stageDesktopUi } = await import("../stage-desktop-ui.mjs");
  const { scope, scopeId, guard } = policy(directory);
  const host = scope.hosts.find(({ id }) => id === request.host);
  if (!host || request.scopeId !== scopeId || request.action !== "stage" ||
    host.root !== NodePath.resolve(root) || checkManifest(scope, bundle) !== request.manifest)
    throw Error("Unapproved UI destination or artifact");
  let latest;
  async function authorize() {
    guard();
    const live = await command(host.probe, request);
    checkLive(scope, host, live);
    latest = live;
    if (live.current !== host.rollback)
      throw Error("UI rollback target or destination changed");
    guard();
  }
  await authorize();
  await stageDesktopUi(bundle, root, scope.shell, scope.pin, scope.server, async (target, ui) => {
    if (ui.revision !== scope.revision || checkManifest(scope, target) !== request.manifest)
      throw Error("Changed UI artifact");
    await authorize();
  });
  return { ...latest, status: "staged", revision: scope.revision, manifest: request.manifest };
}

export async function runDesktopUi(directory, dist, readKey) {
  const { inspect, produce } = await import("../build-desktop-ui.mjs");
  const { scope, raw, file, scopeId, guard } = policy(directory);
  const { base, revision, filesSha256, shell, server, bridge, sequence } = scope;
  const bundle = NodePath.resolve(directory, "ui-bundle");
  return withJournal(NodePath.join(directory, "ui"), raw, async (journal) => {
    function check() {
      if (NodeFS.existsSync(NodePath.join(directory, "STOP"))) journal.save("stop", "requested");
      journal.guard();
      guard();
    }
    async function timed(name, operation) {
      check();
      const start = performance.now();
      try {
        return await operation();
      } finally {
        journal.save("ms:" + name, String(Math.round(performance.now() - start)));
      }
    }
    const inspected = await timed("inspect", () => inspect(base, dist));
    if (inspected.revision !== revision || inspected.filesSha256 !== filesSha256)
      throw Error("Unapproved UI inputs");
    let manifest;
    async function ask(host, action) {
      const request = {
        scopeId, host: host.id, action, nonce: NodeCrypto.randomUUID(),
        ...(action === "validate" ? { dist: NodePath.resolve(dist) } : { manifest, bundle }),
      };
      const { result, signature } = await timed(host.id + ":" + action, () =>
        command(scope.transport, request));
      check();
      if (!NodeCrypto.verify(null, proofBytes(request, result), host.publicKey,
        Buffer.from(signature, "base64"))) throw Error("Invalid UI host proof");
      checkLive(scope, host, result);
      journal.save("proof:" + host.id + ":" + action, JSON.stringify({ request, result, signature }));
      return result;
    }
    if (!NodeFS.existsSync(bundle)) {
      if (journal.get("signing")) throw Error("Missing signed UI bundle, reconcile signing intent");
      // A deferred destination must not block validation on an available peer.
      let proof;
      for (const host of scope.hosts) {
        try {
          proof = await ask(host, "validate");
          break;
        } catch {
          check();
        }
      }
      if (!proof) throw Error("No verified UI compatibility runner");
      if (proof.revision !== revision || proof.filesSha256 !== filesSha256 ||
        proof.rendered !== true || proof.authenticated !== true || proof.bridgeRoundTrip !== true)
        throw Error("UI compatibility failed");
      journal.save("validated", scopeId);
      journal.save("signing", scopeId);
      await timed("sign", () => produce(
        { base, revision, filesSha256, shell, server, bridge, passed: true },
        dist, bundle, sequence, scope.pin, readKey,
      ));
    }
    if (journal.get("validated") !== scopeId) throw Error("Missing UI validation");
    manifest = checkManifest(scope, bundle);
    const verify = () => {
      check();
      if (checkManifest(scope, bundle) !== manifest ||
        inspect(base, NodePath.join(bundle, "client")).filesSha256 !== filesSha256)
        throw Error("Changed UI bundle");
    };
    await timed("verify", verify);
    function verifyHealth(host, prior, state) {
      const active = state.status === "active";
      if (!prior || (prior === "rolled-back" && active) || state.revision !== revision ||
        state.manifest !== manifest || state.current !== (active ? revision : host.rollback) ||
        state.rendered !== true || state.authenticated !== true ||
        (!active && state.quarantined !== true))
        throw Error("Unverified UI activation or rollback");
    }
    async function advance(host) {
      const key = "host:" + host.id;
      const prior = journal.get(key);
      const state = await ask(host, "inspect");
      if (state.status === "active" || state.status === "rolled-back") {
        verifyHealth(host, prior, state);
        return state.status;
      }
      if (prior) {
        if (state.status === "staged" && state.manifest === manifest &&
          state.revision === revision && state.current === host.rollback &&
          (prior === "intent" || prior === "staged")) return "staged";
        throw Error("Uncertain UI stage, inspect before recovery");
      }
      if (state.status !== "missing" || state.current !== host.rollback)
        throw Error("UI destination unavailable or changed");
      verify();
      journal.save(key, "intent");
      const reply = await ask(host, "stage");
      if (reply.status !== "staged" || reply.revision !== revision || reply.manifest !== manifest)
        throw Error("Uncertain UI stage");
      journal.save(key, "staged");
      return "staged";
    }
    // Drain every host before the shared journal lock is released.
    const observations = await Promise.allSettled(scope.hosts.map(advance));
    // A slower transfer may outlive a healthy host's permission or service.
    // Only commit terminal outcomes after a fresh, nonce-bound observation.
    const results = await Promise.allSettled(observations.map(async (observation, index) => {
      if (observation.status === "rejected") throw observation.reason;
      const status = observation.value;
      if (status !== "active" && status !== "rolled-back") return status;
      const host = scope.hosts[index];
      const state = await ask(host, "inspect");
      if (state.status !== status) throw Error("UI health changed during release");
      const key = "host:" + host.id;
      verifyHealth(host, journal.get(key), state);
      check();
      journal.save(key, status);
      return status;
    }));
    check();
    return results.map((result, index) => ({
      host: scope.hosts[index].id,
      status: result.status === "fulfilled" ? result.value : "blocked",
      ...(result.status === "rejected" ? { reason: result.reason.message } : {}),
    }));
  }, file);
}
