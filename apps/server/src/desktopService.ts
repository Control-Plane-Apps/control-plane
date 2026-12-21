// @effect-diagnostics nodeBuiltinImport:off - Native service ownership uses OS processes and filesystem locks.
// The backend owns the lock for its entire OS process lifetime. In particular,
// Electron exiting or closing its Effect scopes cannot release this writer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { acquireWriter, serviceRoot, serveControl } from "@t3tools/shared/independentService";
import type { ServerConfig } from "./config.ts";

import { serviceDrain } from "./serviceDrain.ts";
import * as NodeTimersPromises from "node:timers/promises";
let writer: ReturnType<typeof acquireWriter>;
export async function ownDesktopService(
  config: ServerConfig["Service"],
  platform: NodeJS.Platform,
): Promise<ServerConfig["Service"]> {
  const home = process.env.CPLANE_DESKTOP_WRITER_ROOT;
  const independent = process.env.CPLANE_INDEPENDENT_AGENT_SERVICE === "1";
  const version = process.env.CPLANE_DESKTOP_RUNTIME_VERSION;
  delete process.env.CPLANE_DESKTOP_WRITER_ROOT;
  delete process.env.CPLANE_DESKTOP_RUNTIME_VERSION;
  delete process.env.CPLANE_INDEPENDENT_AGENT_SERVICE;
  if (!home && !independent) return config;
  if (
    platform !== "darwin" ||
    config.mode !== "desktop" ||
    !config.desktopBootstrapToken ||
    config.devUrl ||
    home !== config.baseDir ||
    writer
  )
    throw Error("Invalid desktop service launch");
  const root = serviceRoot(home);
  // A short status probe can briefly hold the same SQLite reservation.
  for (let attempt = 0; attempt < 3; attempt++) {
    writer = acquireWriter(root);
    if (writer) break;
    await NodeTimersPromises.setTimeout(25);
  }
  if (!writer) throw Error("Another desktop backend owns this home");
  if (!independent) {
    // Only the exclusive owner can retire a previous service's discovery key.
    // Otherwise the ordinary writer lock makes that stale key look live.
    NodeFS.rmSync(NodePath.join(root, "key"), { force: true });
    return config;
  }
  if (!version || !config.host || !config.appId)
    throw Error("Incomplete desktop service bootstrap");
  let issue: ((credential: string) => void) | undefined;
  const control = await serveControl(
    root,
    {
      port: config.port,
      host: config.host,
      appId: config.appId,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      tailscaleServePort: config.tailscaleServePort,
    },
    version,
    {
      credential() {
        if (!issue) throw Error("Authentication unavailable");
        const credential = NodeCrypto.randomBytes(24).toString("hex");
        issue(credential);
        return credential;
      },
      drain: async () => (await serviceDrain()?.drain()) ?? "blocked",
      resume: async () => {
        await serviceDrain()?.resume();
      },
      shutdown: () => process.kill(process.pid, "SIGTERM"),
    },
  );
  return {
    ...config,
    independentService: true,
    markDesktopServiceReady: control.markReady,
    registerDesktopGrant: (callback) => {
      issue = callback;
    },
  };
}
