import * as Crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as FS from "node:fs";
import * as Path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { acquireWriter, contact, serveControl, serviceRoot } from "@t3tools/shared/independentService";
import * as Effect from "effect/Effect";
import type { WebContents } from "electron";
import { expect, it, vi } from "vite-plus/test";
import { UI_HEALTH, UI_PROBE } from "../ipc/channels.ts";
import { openUiEvidence } from "./DesktopUiEvidence.ts";
import { openSignedUi } from "./DesktopUiSignature.ts";
import { createUiWindows } from "./DesktopUiWindow.ts";

const sha = (text: string) => Crypto.createHash("sha256").update(text).digest("hex");
const keyPair = () => Crypto.generateKeyPairSync("ed25519");
const pem = (key = keyPair().publicKey) => key.export({ type: "spki", format: "pem" }).toString();

for (const selection of ["validation", "bundled", "active"] as const) {
  const kind = selection === "validation" ? "validation" : "observation";
  it.skipIf(process.platform === "win32")(
    "requires a fresh main frame round trip and authenticated owner for " + selection,
    async ({ onTestFinished }) => {
      const home = FS.mkdtempSync("/tmp/ui-proof-");
      const root = Path.join(home, "userdata", "desktop-ui");
      const directory = Path.join(root, "evidence");
      const client = Path.join(home, "client");
      const service = serviceRoot(home);
      const writer = acquireWriter(service)!;
      const server = await serveControl(
        service,
        {
          host: "127.0.0.1",
          port: 3773,
          appId: "fixture",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        },
        "1.2.3",
        {
          credential: () => "fixture",
          resume: async () => {},
          drain: async () => "blocked",
          shutdown: () => {},
        },
      );
      const contents = new EventEmitter();
      onTestFinished(() => {
        contents.emit("destroyed");
        server.close();
        writer.close();
        FS.rmSync(home, { recursive: true, force: true });
      });
      server.markReady();
      const serviceId = (await contact(service)).generation;
      FS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      FS.mkdirSync(client);
      const revision = "a".repeat(40);
      const files = [
        ["app.js", "fixture"],
        ["index.html", '<script src="/__ui/' + revision + '/app.js"></script>'],
      ] as const;
      const manifest = files.map(([path, text]) => {
        FS.writeFileSync(Path.join(client, path), text);
        return { path, size: Buffer.byteLength(text), sha256: sha(text) };
      });
      const filesSha256 = sha(JSON.stringify(manifest));
      const key = keyPair();
      const release = keyPair();
      const pin = pem(release.publicKey);
      const scope = JSON.stringify({
        approval: "fixture",
        revision,
        filesSha256,
        sequence: 7,
        shell: "1.2.2",
        server: "1.2.3",
        bridge: 1,
        pin,
        controllerKey: pem(),
        hosts: [{
          id: "test",
          serviceRoot: service,
          serviceId,
          root,
          rollback: "bundled",
          publicKey: pem(),
          evidenceKey: pem(key.publicKey),
        }],
      });
      const file = (name: string) => Path.join(directory, name);
      const write = (name: string, text: string) =>
        FS.writeFileSync(file(name), text, { mode: 0o600 });
      write("ui-scope.json", scope);
      write("host-id", "test");
      write("permission", sha(scope));
      write("evidence.pem", key.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
      if (selection === "active") {
        const bundle = Path.join(root, "revisions", revision);
        FS.mkdirSync(bundle, { recursive: true });
        FS.cpSync(client, Path.join(bundle, "client"), { recursive: true });
        const raw = JSON.stringify({
          channel: "stable",
          revision,
          sequence: 7,
          compatibility: [{ shell: "1.2.2", server: "1.2.3", bridge: 1 }],
          files: manifest,
        });
        FS.writeFileSync(Path.join(bundle, "manifest.json"), raw);
        FS.writeFileSync(
          Path.join(bundle, "manifest.sig"),
          Crypto.sign(null, Buffer.from(raw), release.privateKey).toString("base64"),
        );
        FS.writeFileSync(
          Path.join(root, "selection.json"),
          JSON.stringify({ highest: 7, active: { revision, sequence: 7 }, previous: null }),
        );
      }
      let attached: string | null = "1.2.3";
      const config = { root, version: "1.2.2", serverVersion: () => attached };
      const loader = await Effect.runPromise(openSignedUi(config, pin).pipe(Effect.provide(NodeServices.layer)));
      if (!loader) throw Error("Fixture loader unavailable");
      if (kind === "validation") {
        write("validation-mode", sha(scope));
        FS.writeFileSync(Path.join(client, "app.js"), "changed");
        await expect(openUiEvidence(config, client, loader, pin)).rejects.toThrow("Unapproved");
        FS.writeFileSync(Path.join(client, "app.js"), "fixture");
      }
      const evidence = await openUiEvidence(config, client, loader, pin);
      if (!evidence) throw Error("Fixture policy unavailable");
      const respond = vi.spyOn(evidence, "respond");
      const windows = createUiWindows(loader, evidence);
      const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
      const mainFrame = {};
      let url = "";
      const send = vi.fn();
      const loaded = Promise.withResolvers<void>();
      const web = Object.assign(contents, {
        ipc, mainFrame, send,
        getURL: () => url,
        isDestroyed: () => false,
        loadURL: async (location: string) => {
          url = location;
          const index = await windows.serve(new URL(url));
          if (selection !== "bundled" && !index?.bytes) throw Error("Missing measured index");
          loaded.resolve();
        },
      });
      windows.attach(web as unknown as WebContents, "t3code://app/")();
      await loaded.promise;
      await Promise.resolve();
      const ticket = new URL(url).searchParams.get("__uiTicket");
      const event = { senderFrame: mainFrame, sender: web };
      ipc.emit(UI_HEALTH, event, ticket, "rendered");
      expect(send).not.toHaveBeenCalled();
      ipc.emit(UI_HEALTH, event, ticket, "connected");
      expect(send).toHaveBeenCalledWith(UI_PROBE, expect.any(String), "evidence");
      const nonce = send.mock.calls[0]![1];
      ipc.emit(UI_HEALTH, { senderFrame: {} }, ticket, "evidence", nonce, 1);
      ipc.emit(UI_HEALTH, event, ticket, "evidence", "old", 1);
      ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 2);
      await Promise.all(respond.mock.results.map((result) => result.value));
      const output = file(kind + ".json");
      expect(FS.existsSync(output)).toBe(false);
      ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 1);
      ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 1);
      await Promise.all(respond.mock.results.map((result) => result.value));
      const { data, signature } = JSON.parse(FS.readFileSync(output, "utf8"));
      expect(data).toEqual({
        scopeId: sha(scope), host: "test", serviceId, server: "1.2.3", shell: "1.2.2",
        bridge: 1, revision, filesSha256, current: selection === "bundled" ? "bundled" : revision,
        authenticated: true, rendered: true, bridgeRoundTrip: true, quarantined: false,
        at: expect.any(Number),
      });
      expect(Crypto.verify(
        null,
        Buffer.from(JSON.stringify(["desktop-ui-" + kind + "-v1", data])),
        key.publicKey,
        Buffer.from(signature, "base64"),
      )).toBe(true);
      FS.unlinkSync(output);
      const challengeAgain = () => {
        const next = evidence.issue(
          web as unknown as WebContents,
          ticket!,
          evidence.validation ?? loader.current(),
        );
        ipc.emit(UI_HEALTH, event, ticket, "evidence", next, 1);
        return respond.mock.results.at(-1)!.value;
      };
      ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 1);
      await respond.mock.results.at(-1)!.value;
      expect(FS.existsSync(output)).toBe(false);
      write("HOLD", "");
      await expect(challengeAgain()).rejects.toThrow("permission");
      FS.unlinkSync(file("HOLD"));
      attached = null;
      await expect(challengeAgain()).rejects.toThrow("Unverified UI evidence");
      attached = "1.2.3";
      write("evidence.pem", release.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
      await expect(challengeAgain()).rejects.toThrow("signing identity");
      FS.unlinkSync(file("evidence.pem"));
      await expect(challengeAgain()).rejects.toThrow();
      expect(FS.existsSync(output)).toBe(false);
    },
  );
}
