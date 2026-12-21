// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Signed native evidence requires byte-exact JSON fixtures and a shared wall clock.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { contact, serviceRoot } from "@t3tools/shared/independentService";
import type { IpcMainEvent, WebContents } from "electron";
import type { DesktopUiConfig } from "./DesktopUiSignature.ts";
import type { UiLoader, VerifiedUi } from "./DesktopUiLoader.ts";

declare const __T3CODE_DESKTOP_UI_PUBLIC_KEY__: string;

const digest = (bytes: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

function assertPrivate(path: string, directory = false) {
  const stat = NodeFS.lstatSync(path);
  if (
    !NodePath.isAbsolute(path) ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw Error("Invalid private UI evidence path");
}

function pin(pem: string) {
  const key = NodeCrypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw Error("Invalid UI evidence key");
  return key.export({ type: "spki", format: "pem" }).toString();
}

// Validation precedes release signing. Only measure the client embedded in
// this compatibility shell, never execute an incoming transport directory.
async function packagedClient(
  directory: string,
  revision: string,
  sequence: number,
  filesSha256: string,
): Promise<VerifiedUi> {
  const manifest: { path: string; size: number; sha256: string }[] = [];
  let index = "";
  async function visit(relative: string) {
    const path = NodePath.join(directory, relative);
    const stat = await NodeFS.promises.lstat(path);
    if (stat.isDirectory()) {
      for (const name of (await NodeFS.promises.readdir(path)).sort()) {
        if (!relative && name === ".vite") {
          const meta = NodePath.join(path, name);
          if ((await NodeFS.promises.lstat(meta)).isDirectory()) {
            const entries = await NodeFS.promises.readdir(meta);
            if (
              entries.length === 1 &&
              entries[0] === "manifest.json" &&
              (await NodeFS.promises.lstat(NodePath.join(meta, "manifest.json"))).isFile()
            )
              continue;
          }
        }
        if (name.startsWith(".") || /[\\?#%\p{Cc}]/u.test(name)) throw Error("Invalid UI asset");
        await visit(NodePath.join(relative, name));
      }
      return;
    }
    if (!stat.isFile()) throw Error("Invalid packaged UI file");
    const bytes = await NodeFS.promises.readFile(path);
    if (relative === "index.html") index = bytes.toString("utf8");
    manifest.push({ path: relative, size: bytes.length, sha256: digest(bytes) });
  }
  await visit("");
  const files = new Map(manifest.map((file) => [file.path, file.sha256]));
  const prefix = "/__ui/" + revision + "/";
  const refs = [...index.matchAll(/\b(src|href)\s*=\s*["']([^"']+)["']/gi)];
  if (
    digest(JSON.stringify(manifest)) !== filesSha256 ||
    !refs.some(([, attr, url]) => attr === "src" && url?.endsWith(".js")) ||
    refs.some(([, , url]) => !url?.startsWith(prefix) || !files.has(url.slice(prefix.length)))
  )
    throw Error("Unapproved packaged UI");
  return { revision, sequence, directory, filesSha256, files };
}

export type DesktopUiEvidence = NonNullable<Awaited<ReturnType<typeof openUiEvidence>>>;

// Provision the receiver's private policy under desktop-ui/evidence before
// launch. A validation-only shell additionally requires validation-mode
// containing this exact scope digest and a clean UI selection directory.
export async function openUiEvidence(
  config: DesktopUiConfig,
  assetDirectory: string,
  loader: UiLoader,
  releaseKey = __T3CODE_DESKTOP_UI_PUBLIC_KEY__,
) {
  const { root, version } = config;
  const serverVersion = config.serverVersion;
  if (typeof serverVersion !== "function") return;
  const attachedVersion = serverVersion;
  const directory = NodePath.join(root, "evidence");
  if (!NodeFS.existsSync(directory)) return;
  const path = (name: string) => NodePath.join(directory, name);
  const read = (name: string) => {
    assertPrivate(path(name));
    return NodeFS.readFileSync(path(name), "utf8");
  };
  assertPrivate(directory, true);
  const raw = read("ui-scope.json");
  const scopeId = digest(raw);
  const scope = JSON.parse(raw);
  const { revision, filesSha256, sequence } = scope;
  const id = read("host-id").trim();
  const hosts = scope.hosts.filter((entry: { id: string }) => entry.id === id);
  const host = hosts[0];
  const service = serviceRoot(NodePath.dirname(NodePath.dirname(root)));
  if (
    !/^[\w.-]+$/.test(id) ||
    hosts.length !== 1 ||
    host.root !== root ||
    host.serviceRoot !== service ||
    typeof host.serviceId !== "string" ||
    !host.serviceId ||
    typeof host.rollback !== "string" ||
    !host.rollback ||
    typeof scope.approval !== "string" ||
    !scope.approval.trim() ||
    typeof revision !== "string" ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    typeof filesSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(filesSha256) ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    scope.shell !== version ||
    scope.bridge !== 1 ||
    typeof scope.server !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(scope.server) ||
    pin(scope.pin) !== pin(releaseKey) ||
    new Set([scope.pin, scope.controllerKey, host.publicKey, host.evidenceKey].map(pin)).size !== 4
  )
    throw Error("Invalid UI evidence policy");
  const validating = NodeFS.existsSync(path("validation-mode"));
  function guard() {
    assertPrivate(directory, true);
    if (
      NodeFS.existsSync(path("STOP")) ||
      NodeFS.existsSync(path("HOLD")) ||
      read("ui-scope.json") !== raw ||
      read("host-id").trim() !== id ||
      read("permission").trim() !== scopeId ||
      NodeFS.existsSync(path("validation-mode")) !== validating ||
      (validating &&
        (read("validation-mode").trim() !== scopeId ||
          NodeFS.existsSync(NodePath.join(root, "selection.json")) ||
          NodeFS.existsSync(NodePath.join(root, "candidate.json"))))
    )
      throw Error("UI evidence permission changed");
  }
  guard();
  const validation = validating
    ? await packagedClient(assetDirectory, revision, sequence, filesSha256)
    : undefined;
  guard();
  const kind = validating ? "validation" : "observation";
  // Called only after a fresh nonce traverses main, preload and the mounted
  // client. The renderer supplies neither policy fields nor signing input.
  async function publish(ui: VerifiedUi | null, started: number, stillCurrent: () => boolean) {
    const current = ui?.revision ?? "bundled";
    function check() {
      guard();
      if (
        !stillCurrent() ||
        Date.now() < started ||
        Date.now() - started > 4000 ||
        attachedVersion() !== scope.server ||
        (validation ? ui !== validation : (loader.current() ?? null) !== ui) ||
        (current !== revision && current !== host.rollback) ||
        (current === revision &&
          (!ui || ui.filesSha256 !== filesSha256 || ui.sequence !== sequence))
      )
        throw Error("Unverified UI evidence");
    }
    check();
    const status = await contact(service);
    if (
      status.ready !== true ||
      status.generation !== host.serviceId ||
      status.version !== scope.server
    )
      throw Error("Unverified UI service");
    check();
    const key = NodeCrypto.createPrivateKey(read("evidence.pem"));
    if (
      key.asymmetricKeyType !== "ed25519" ||
      !NodeCrypto.createPublicKey(key).equals(NodeCrypto.createPublicKey(host.evidenceKey))
    )
      throw Error("Unverified UI signing identity");
    const data = {
      scopeId,
      host: id,
      serviceId: status.generation,
      server: status.version,
      shell: version,
      bridge: 1,
      revision,
      filesSha256,
      current,
      authenticated: true,
      rendered: true,
      bridgeRoundTrip: true,
      quarantined: current === host.rollback && loader.quarantined(revision, sequence),
      at: started,
    };
    const bytes = Buffer.from(JSON.stringify(["desktop-ui-" + kind + "-v1", data]));
    const signature = NodeCrypto.sign(null, bytes, key).toString("base64");
    const temporary = path(NodeCrypto.randomUUID() + ".tmp");
    NodeFS.writeFileSync(temporary, JSON.stringify({ data, signature }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      check();
      NodeFS.renameSync(temporary, path(kind + ".json"));
    } finally {
      NodeFS.rmSync(temporary, { force: true });
    }
  }
  const challenges = new WeakMap<
    WebContents,
    {
      frame: WebContents["mainFrame"];
      nonce: string;
      at: number;
      ticket: string;
      ui: VerifiedUi | null;
    }
  >();
  return {
    validation,
    issue(contents: WebContents, ticket: string, ui: VerifiedUi | null) {
      const nonce = NodeCrypto.randomUUID();
      challenges.set(contents, { frame: contents.mainFrame, nonce, at: Date.now(), ticket, ui });
      return nonce;
    },
    cancel(contents: WebContents) {
      challenges.delete(contents);
    },
    async respond(
      event: IpcMainEvent,
      ticket: string,
      nonce: unknown,
      bridge: unknown,
      stillCurrent: () => boolean,
    ) {
      const contents = event.sender;
      const challenge = challenges.get(contents);
      if (
        !challenge ||
        challenge.frame !== event.senderFrame ||
        challenge.ticket !== ticket ||
        !challenge.nonce ||
        challenge.nonce !== nonce ||
        bridge !== 1
      )
        return;
      // Consume the nonce immediately. Keep the sample revocable until
      // the authenticated service round trip and atomic write finish.
      challenge.nonce = "";
      await publish(
        challenge.ui,
        challenge.at,
        () =>
          challenges.get(contents) === challenge &&
          stillCurrent() &&
          contents.mainFrame === challenge.frame &&
          new URL(contents.getURL()).searchParams.get("__uiTicket") === ticket,
      );
    },
  };
}
