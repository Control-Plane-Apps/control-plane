// Private per-host mount (host.inbox), shared only with the controller.
// Both sides have their own private policy directory with identical ui-scope.json.
// Controller: controller.pem. Host: host.pem, host-id, permission, validation.json,
// observation.json. Never place credentials in the mount. The approved scope
// pins controllerKey, host.publicKey, host.evidenceKey and host.serviceRoot.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { contact } from "../../packages/shared/src/independentService.ts";
import { measureAssets } from "../build-desktop-ui.mjs";
import { policy, proofBytes, observeDesktopUi, receiveDesktopUi } from "./desktop-ui-job.mjs";
import { withJournal } from "./release-journal.ts";

const read = (path) => NodeFS.readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));
const bytes = (kind, data) => Buffer.from(JSON.stringify(["desktop-ui-" + kind + "-v1", data]));

function privatePath(path, directory = false) {
  const stat = NodeFS.lstatSync(path);
  if (!NodePath.isAbsolute(path) || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      !(directory ? stat.isDirectory() : stat.isFile()))
    throw Error("Expected private UI release path");
  return path;
}

function signer(directory, name, pin) {
  const key = NodeCrypto.createPrivateKey(read(privatePath(NodePath.join(directory, name))));
  if (key.asymmetricKeyType !== "ed25519" || !NodeCrypto.createPublicKey(key).equals(NodeCrypto.createPublicKey(pin)))
    throw Error("Incorrect UI signing credential");
  return (payload) => NodeCrypto.sign(null, payload, key).toString("base64");
}

function verify(pin, kind, { data, signature }, ttl) {
  const key = NodeCrypto.createPublicKey(pin);
  const age = Date.now() - data.at;
  if (key.asymmetricKeyType !== "ed25519" || !Number.isSafeInteger(data.at) ||
      age < 0 || age > ttl ||
      !NodeCrypto.verify(null, bytes(kind, data), key, Buffer.from(signature, "base64")))
    throw Error("Invalid or expired UI " + kind);
  return data;
}

function local(directory, request) {
  const config = policy(privatePath(directory, true));
  config.guard();
  const id = read(NodePath.join(directory, "host-id")).trim();
  const host = config.scope.hosts.find((item) => item.id === id);
  if (!host || request.host !== id || request.scopeId !== config.scopeId ||
      read(NodePath.join(directory, "permission")).trim() !== config.scopeId)
    throw Error("UI host authorization unavailable");
  const pins = [config.scope.pin, config.scope.controllerKey, host.publicKey, host.evidenceKey]
    .map((pin) => {
      const key = NodeCrypto.createPublicKey(pin);
      if (key.asymmetricKeyType !== "ed25519") throw Error("Invalid UI trust key");
      return key.export({ type: "spki", format: "pem" });
    });
  if (new Set(pins).size !== pins.length) throw Error("UI signing roles must be independent");
  return { ...config, host };
}

// The isolated compatibility runner and live shell observer attest separately
// from the delivery agent. Never infer authentication from a candidate pointer.
// Signed data binds kind, scope digest, host, service generation, versions,
// bridge, revision, asset digest, current selection and the observed health.
export async function probeUi(directory, request) {
  const { host, scope, scopeId } = local(directory, request);
  if (!NodePath.isAbsolute(host.serviceRoot)) throw Error("Unknown desktop service root");
  const status = await contact(host.serviceRoot);
  if (status.ready !== true || status.generation !== host.serviceId || status.version !== scope.server)
    throw Error("Desktop service is unavailable or changed");
  const validation = request.action === "validate";
  const kind = validation ? "validation" : "observation";
  const data = verify(host.evidenceKey, kind, json(NodePath.join(directory, kind + ".json")),
    validation ? 300_000 : 5_000);
  if (data.scopeId !== scopeId || data.host !== host.id ||
      data.serviceId !== status.generation || data.server !== status.version ||
      data.shell !== scope.shell || data.bridge !== scope.bridge ||
      data.revision !== scope.revision || data.filesSha256 !== scope.filesSha256 ||
      data.authenticated !== true || data.rendered !== true || data.bridgeRoundTrip !== true ||
      (validation ? data.current !== scope.revision :
        data.current !== host.rollback && data.current !== scope.revision))
    throw Error("Missing verified desktop health evidence");
  local(directory, request);
  return {
    host: host.id, shell: data.shell, server: status.version, bridge: data.bridge,
    serviceId: status.generation, revision: data.revision, filesSha256: data.filesSha256,
    current: data.current, quarantined: data.quarantined === true,
    rendered: data.rendered, authenticated: data.authenticated, bridgeRoundTrip: data.bridgeRoundTrip,
    observedAt: data.at, authorized: true, stopped: false, held: false,
  };
}

function copyPayload(scope, request, target) {
  const stage = request.action === "stage";
  const source = stage ? NodePath.join(request.bundle, "client") : request.dist;
  const assets = measureAssets(scope.revision, source, NodePath.join(target, "client"));
  if (assets.filesSha256 !== scope.filesSha256) throw Error("Unexpected outgoing UI assets");
  if (stage) {
    for (const name of ["manifest.json", "manifest.sig"]) {
      NodeFS.copyFileSync(NodePath.join(request.bundle, name), NodePath.join(target, name), NodeFS.constants.COPYFILE_EXCL);
    }
  }
}

// Only the job journal initiates dispatch. Closing a request withdraws permission
// for a delayed receiver. An absent reply is always an uncertain outcome.
export async function deliverUi(directory, request) {
  const { scope, scopeId, guard } = policy(privatePath(directory, true));
  const host = scope.hosts.find((item) => item.id === request.host);
  if (!host || scopeId !== request.scopeId || !/^[a-f0-9-]{36}$/.test(request.nonce))
    throw Error("Unapproved UI request");
  const sign = signer(directory, "controller.pem", scope.controllerKey);
  const inbox = privatePath(host.inbox, true);
  const folder = NodePath.join(inbox, request.nonce);
  guard();
  NodeFS.mkdirSync(folder, { mode: 0o700 });
  try {
    if (request.action !== "inspect") copyPayload(scope, request, folder);
    const data = { request, at: Date.now() };
    const signature = sign(bytes("dispatch", data));
    NodeFS.writeFileSync(NodePath.join(folder, "pending"), JSON.stringify({ data, signature }));
    guard();
    NodeFS.renameSync(NodePath.join(folder, "pending"), NodePath.join(folder, "request"));
    for (;;) {
      guard();
      const reply = NodePath.join(folder, "reply");
      if (NodeFS.existsSync(reply)) return json(reply);
      if (Date.now() - data.at > 60_000) throw Error("UI delivery outcome unknown");
      await NodeTimersPromises.setTimeout(100);
    }
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
}

// Called by the destination only. No sender-controlled path or command is
// opened on the host. A local journal fences duplicate and delayed stages.
export async function acceptUi(directory, nonce) {
  const { scope, raw } = policy(privatePath(directory, true));
  const id = read(NodePath.join(directory, "host-id")).trim();
  const host = scope.hosts.find((item) => item.id === id);
  if (!host || !/^[a-f0-9-]{36}$/.test(nonce)) throw Error("Invalid UI destination");
  const folder = privatePath(NodePath.join(privatePath(host.inbox, true), nonce), true);
  const pending = NodePath.join(folder, "request");
  const { request } = verify(scope.controllerKey, "dispatch", json(pending), 60_000);
  if (request.nonce !== nonce || !["validate", "inspect", "stage"].includes(request.action))
    throw Error("Invalid UI operation");
  local(directory, request);
  const sign = signer(directory, "host.pem", host.publicKey);
  return withJournal(NodePath.join(directory, "ui-receiver"), raw, async (journal) => {
    function check() {
      journal.guard();
      local(directory, request);
      const data = verify(scope.controllerKey, "dispatch", json(pending), 60_000);
      if (JSON.stringify(data.request) !== JSON.stringify(request)) throw Error("UI request changed");
    }
    async function probe(dir, input) {
      check();
      const result = await probeUi(dir, input);
      check();
      return result;
    }
    check();
    if (journal.get(nonce)) throw Error("UI request already consumed");
    journal.save(nonce, "received");
    let result;
    if (request.action === "stage") {
      if (journal.get("stage")) throw Error("UI stage already dispatched");
      journal.save("stage", nonce);
      // Copy only measured assets and the two signature files. Never copy
      // request, reply or other mount contents into the desktop revision.
      const scratch = NodeFS.mkdtempSync(NodePath.join(directory, "incoming-"));
      try {
        copyPayload(scope, { action: "stage", bundle: folder }, scratch);
        result = await receiveDesktopUi(request, scratch, host.root, directory, probe);
      } finally {
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      }
    } else {
      result = await observeDesktopUi(request, NodePath.join(folder, "client"), host.root, directory, probe);
    }
    check();
    return { result, signature: sign(proofBytes(request, result)) };
  });
}

// Run on the destination for the approved release window only. A receiver
// restart can inspect existing requests but cannot replay a consumed stage.
export async function serveUi(directory, signal) {
  const { scope, raw } = policy(privatePath(directory, true));
  const id = read(NodePath.join(directory, "host-id")).trim();
  const host = scope.hosts.find((item) => item.id === id);
  if (!host) throw Error("Unknown local UI host");
  signer(directory, "host.pem", host.publicKey);
  const inbox = privatePath(host.inbox, true);
  for (;;) {
    if (signal?.aborted) return;
    if (read(NodePath.join(directory, "ui-scope.json")) !== raw ||
        NodeFS.existsSync(NodePath.join(directory, "STOP"))) throw Error("UI receiver stopped");
    for (const nonce of NodeFS.readdirSync(inbox)) {
      if (!/^[a-f0-9-]{36}$/.test(nonce)) continue;
      const folder = NodePath.join(inbox, nonce);
      if (!NodeFS.existsSync(NodePath.join(folder, "request")) || NodeFS.existsSync(NodePath.join(folder, "reply")))
        continue;
      privatePath(folder, true);
      const response = await acceptUi(directory, nonce).catch(() => ({ error: "UI request refused" }));
      try {
        const temp = NodePath.join(folder, NodeCrypto.randomUUID() + ".tmp");
        NodeFS.writeFileSync(temp, JSON.stringify(response), { flag: "wx" });
        NodeFS.renameSync(temp, NodePath.join(folder, "reply"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    await NodeTimersPromises.setTimeout(100);
  }
}
