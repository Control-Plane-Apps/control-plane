import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  acquireWriter,
  contact,
  serveControl,
  serviceRoot,
} from "@t3tools/shared/independentService";
import * as Effect from "effect/Effect";
import type { WebContents } from "electron";
import { it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { expect, vi } from "vite-plus/test";
import { UI_HEALTH, UI_PROBE } from "../ipc/channels.ts";
import { installUiProbe } from "../preloadUiProbe.ts";
import { openUiEvidence } from "./DesktopUiEvidence.ts";
import { openSignedUi } from "./DesktopUiSignature.ts";
import { createUiWindows } from "./DesktopUiWindow.ts";

const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const keyPair = () => NodeCrypto.generateKeyPairSync("ed25519");
const pem = (key = keyPair().publicKey) => key.export({ type: "spki", format: "pem" }).toString();

for (const selection of ["validation", "bundled", "active"] as const) {
  const kind = selection === "validation" ? "validation" : "observation";
  it.effect.skipIf(HostProcessPlatform.defaultValue() === "win32")(
    "requires a fresh main frame round trip and authenticated owner for " + selection,
    () =>
      Effect.gen(function* () {
        const home = NodeFS.mkdtempSync("/tmp/ui-proof-");
        const root = NodePath.join(home, "userdata", "desktop-ui");
        const directory = NodePath.join(root, "evidence");
        const client = NodePath.join(home, "client");
        const service = serviceRoot(home);
        const writer = acquireWriter(service)!;
        const server = yield* Effect.promise(() =>
          serveControl(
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
          ),
        );
        const contents = new NodeEvents.EventEmitter();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            contents.emit("destroyed");
            server.close();
            writer.close();
            NodeFS.rmSync(home, { recursive: true, force: true });
          }),
        );
        server.markReady();
        const serviceId = (yield* Effect.promise(() => contact(service))).generation;
        NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
        NodeFS.mkdirSync(client);
        const revision = "a".repeat(40);
        const files = [
          ["app.js", "fixture"],
          ["index.html", '<script src="/__ui/' + revision + '/app.js"></script>'],
        ] as const;
        const manifest = files.map(([path, text]) => {
          NodeFS.writeFileSync(NodePath.join(client, path), text);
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
          hosts: [
            {
              id: "test",
              serviceRoot: service,
              serviceId,
              root,
              rollback: "bundled",
              publicKey: pem(),
              evidenceKey: pem(key.publicKey),
            },
          ],
        });
        const file = (name: string) => NodePath.join(directory, name);
        const write = (name: string, text: string) =>
          NodeFS.writeFileSync(file(name), text, { mode: 0o600 });
        write("ui-scope.json", scope);
        write("host-id", "test");
        write("permission", sha(scope));
        write("evidence.pem", key.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
        if (selection === "active") {
          const bundle = NodePath.join(root, "revisions", revision);
          NodeFS.mkdirSync(bundle, { recursive: true });
          NodeFS.cpSync(client, NodePath.join(bundle, "client"), { recursive: true });
          const raw = JSON.stringify({
            channel: "stable",
            revision,
            sequence: 7,
            compatibility: [{ shell: "1.2.2", server: "1.2.3", bridge: 1 }],
            files: manifest,
          });
          NodeFS.writeFileSync(NodePath.join(bundle, "manifest.json"), raw);
          NodeFS.writeFileSync(
            NodePath.join(bundle, "manifest.sig"),
            NodeCrypto.sign(null, Buffer.from(raw), release.privateKey).toString("base64"),
          );
          NodeFS.writeFileSync(
            NodePath.join(root, "selection.json"),
            JSON.stringify({ highest: 7, active: { revision, sequence: 7 }, previous: null }),
          );
        }
        let attached: string | null = "1.2.3";
        const config = { root, version: "1.2.2", serverVersion: () => attached };
        const loader = yield* openSignedUi(config, pin).pipe(Effect.provide(NodeServices.layer));
        if (!loader) throw Error("Fixture loader unavailable");
        yield* Effect.promise(async () => {
          if (kind === "validation") {
            write("validation-mode", sha(scope));
            NodeFS.writeFileSync(NodePath.join(client, "app.js"), "changed");
            await expect(openUiEvidence(config, client, loader, pin)).rejects.toThrow("Unapproved");
            NodeFS.writeFileSync(NodePath.join(client, "app.js"), "fixture");
          }
          const evidence = await openUiEvidence(config, client, loader, pin);
          if (!evidence) throw Error("Fixture policy unavailable");
          const respond = vi.spyOn(evidence, "respond");
          const windows = createUiWindows(loader, evidence);
          const ipc = Object.assign(new NodeEvents.EventEmitter(), { handle: vi.fn() });
          const mainFrame = {};
          let url = "";
          const preload = new NodeEvents.EventEmitter();
          const send = vi.fn((channel: string, ...args: unknown[]) => {
            preload.emit(channel, {}, ...args);
          });
          const loaded = Promise.withResolvers<void>();
          const web = Object.assign(contents, {
            ipc,
            mainFrame,
            send,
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
          let mounted = false;
          let authenticated = false;
          const register = installUiProbe(
            Object.assign(preload, {
              send: (channel: string, ...args: unknown[]) => ipc.emit(channel, event, ...args),
            }),
            ticket,
            () => mounted,
          );
          const unsubscribe = register(() => authenticated);
          ipc.emit(UI_HEALTH, event, ticket, "rendered");
          expect(send).not.toHaveBeenCalled();
          ipc.emit(UI_HEALTH, event, ticket, "connected");
          expect(send).toHaveBeenCalledWith(UI_PROBE, expect.any(String), "evidence");
          const nonce = send.mock.calls[0]![1];
          mounted = true;
          preload.emit(UI_PROBE, {}, nonce, "evidence");
          expect(respond).not.toHaveBeenCalled();
          ipc.emit(UI_HEALTH, { senderFrame: {} }, ticket, "evidence", nonce, 1);
          ipc.emit(UI_HEALTH, event, ticket, "evidence", "old", 1);
          ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 2);
          await Promise.all(respond.mock.results.map((result) => result.value));
          const output = file(kind + ".json");
          expect(NodeFS.existsSync(output)).toBe(false);
          authenticated = true;
          preload.emit(UI_PROBE, {}, nonce, "evidence");
          preload.emit(UI_PROBE, {}, nonce, "evidence");
          await Promise.all(respond.mock.results.map((result) => result.value));
          const { data, signature } = JSON.parse(NodeFS.readFileSync(output, "utf8"));
          expect(data).toEqual({
            scopeId: sha(scope),
            host: "test",
            serviceId,
            server: "1.2.3",
            shell: "1.2.2",
            bridge: 1,
            revision,
            filesSha256,
            current: selection === "bundled" ? "bundled" : revision,
            authenticated: true,
            rendered: true,
            bridgeRoundTrip: true,
            quarantined: false,
            at: expect.any(Number),
          });
          expect(
            NodeCrypto.verify(
              null,
              Buffer.from(JSON.stringify(["desktop-ui-" + kind + "-v1", data])),
              key.publicKey,
              Buffer.from(signature, "base64"),
            ),
          ).toBe(true);
          // The transport arrives separately on the integration branch.
          const scripts =
            process.env.UI_CONTRACT_SCRIPTS ??
            NodePath.resolve(import.meta.dirname, "../../../../scripts");
          if (
            process.env.UI_CONTRACT_SCRIPTS ||
            NodeFS.existsSync(NodePath.join(scripts, "lib/desktop-ui-transport.mjs"))
          ) {
            const job = await import(
              /* @vite-ignore */ NodePath.join(scripts, "lib/desktop-ui-job.mjs")
            );
            const request = {
              action: kind === "validation" ? "validate" : "inspect",
              scopeId: sha(scope),
              host: "test",
              manifest:
                selection === "active"
                  ? sha(
                      NodeFS.readFileSync(
                        NodePath.join(root, "revisions", revision, "manifest.json"),
                        "utf8",
                      ),
                    )
                  : undefined,
            };
            const observe = () => job.observeDesktopUi(request, client, root, directory);
            const result = await observe();
            expect(result.current).toBe(data.current);
            expect(result.observedAt).toBe(data.at);
            if (kind === "validation") {
              expect(NodeFS.existsSync(NodePath.join(root, "revisions"))).toBe(false);
              expect(NodeFS.existsSync(NodePath.join(root, "candidate.json"))).toBe(false);
              expect(NodeFS.existsSync(NodePath.join(root, "selection.json"))).toBe(false);
            } else {
              expect(result.status).toBe(selection === "active" ? "active" : "missing");
            }
            const now = vi
              .spyOn(Date, "now")
              .mockReturnValue(data.at + (kind === "validation" ? 300001 : 5001));
            try {
              await expect(observe()).rejects.toThrow("expired");
            } finally {
              now.mockRestore();
            }
          }
          NodeFS.unlinkSync(output);
          const challengeAgain = () => {
            const next = evidence.issue(
              web as unknown as WebContents,
              ticket!,
              evidence.validation ?? loader.current(),
            );
            preload.emit(UI_PROBE, {}, next, "evidence");
            return respond.mock.results.at(-1)!.value;
          };
          ipc.emit(UI_HEALTH, event, ticket, "evidence", nonce, 1);
          await respond.mock.results.at(-1)!.value;
          expect(NodeFS.existsSync(output)).toBe(false);
          const late = evidence.issue(
            web as unknown as WebContents,
            ticket!,
            evidence.validation ?? loader.current(),
          );
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4001);
          preload.emit(UI_PROBE, {}, late, "evidence");
          clock.mockRestore();
          await expect(respond.mock.results.at(-1)!.value).rejects.toThrow(
            "Unverified UI evidence",
          );
          write("HOLD", "");
          await expect(challengeAgain()).rejects.toThrow("permission");
          NodeFS.unlinkSync(file("HOLD"));
          attached = null;
          await expect(challengeAgain()).rejects.toThrow("Unverified UI evidence");
          attached = "1.2.3";
          const invalidScope = scope.replace(serviceId, "wrong-generation");
          write("ui-scope.json", invalidScope);
          write("permission", sha(invalidScope));
          if (kind === "validation") write("validation-mode", sha(invalidScope));
          const wrong = await openUiEvidence(config, client, loader, pin);
          if (!wrong) throw Error("Missing generation fixture");
          const bad = wrong.issue(
            web as unknown as WebContents,
            ticket!,
            wrong.validation ?? loader.current(),
          );
          await expect(
            wrong.respond(
              event as unknown as import("electron").IpcMainEvent,
              ticket!,
              bad,
              1,
              () => true,
            ),
          ).rejects.toThrow("Unverified UI service");
          write("ui-scope.json", scope);
          write("permission", sha(scope));
          if (kind === "validation") write("validation-mode", sha(scope));
          write(
            "evidence.pem",
            release.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          );
          await expect(challengeAgain()).rejects.toThrow("signing identity");
          NodeFS.unlinkSync(file("evidence.pem"));
          await expect(challengeAgain()).rejects.toThrow();
          write("evidence.pem", key.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
          const interrupted = challengeAgain();
          unsubscribe();
          await expect(interrupted).rejects.toThrow("Unverified UI evidence");
          const releaseProbe = register(() => authenticated);
          const pending = challengeAgain();
          contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
          await expect(pending).rejects.toThrow("Unverified UI evidence");
          releaseProbe();
          expect(NodeFS.existsSync(output)).toBe(false);
        });
      }).pipe(Effect.scoped),
  );
}
