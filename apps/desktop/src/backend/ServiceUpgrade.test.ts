// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Native upgrade tickets use absolute expiry across processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { independentLaunch } from "./IndependentBackend.ts";

it("requires a pinned approval for the exact live service and rechecks Stop and revocation", async () => {
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-audit-"));
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  vi.stubEnv("CPLANE_DESKTOP_INDEPENDENT_SERVICE", "1");
  vi.stubGlobal(
    "__CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__",
    publicKey.export({ type: "spki", format: "pem" }),
  );
  try {
    const env = {
      platform: "darwin",
      isPackaged: true,
      isDevelopment: false,
      appVersion: "1.2.4",
      baseDir,
    };
    const launch = independentLaunch(env)!;
    const root = launch.root;
    const owner = {
      version: "1.2.3",
      generation: "fixture-generation",
      appId: "fixture",
      ready: true,
      pid: 1,
      protocol: 1,
      host: "127.0.0.1",
      port: 3773,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    };
    const config = {
      executablePath: "/Applications/Fixture.app/Contents/MacOS/Fixture",
      entryPath: "/Applications/Fixture.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
    };
    const source = NodePath.join(baseDir, "service-upgrades", "fixture", "upgrade.json");
    await NodeFSP.mkdir(NodePath.dirname(source), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(NodePath.join(baseDir, "scope.json"), "{}");
    const ticket = {
      job: baseDir,
      host: "fixture",
      scopeSha256: NodeCrypto.createHash("sha256").update("{}").digest("hex"),
      action: "upgrade-desktop-service",
      generation: owner.generation,
      appId: owner.appId,
      reversible: true,
      approval: "fixture",
      audit: "storage-reviewed",
      from: owner.version,
      to: env.appVersion,
      expiresAt: Date.now() + 60000,
      runtimeId: "a".repeat(24),
      sourceHash: "a".repeat(40),
      targetHash: "b".repeat(40),
    };
    const file = NodePath.join(root, "upgrade.json");
    const write = async (changes: Record<string, unknown> = {}) => {
      const raw = Buffer.from(JSON.stringify({ ...ticket, ...changes }));
      await NodeFSP.writeFile(source, raw, { mode: 0o600 });
      await NodeFSP.writeFile(source + ".sig", NodeCrypto.sign(null, raw, privateKey), {
        mode: 0o600,
      });
      await NodeFSP.writeFile(file, raw, { mode: 0o600 });
      await NodeFSP.writeFile(file + ".sig", NodeCrypto.sign(null, raw, privateKey), {
        mode: 0o600,
      });
    };
    const read = () => launch.upgradeFrom!(owner, config);
    const bundle = NodePath.join(
      root,
      "runtimes",
      owner.version + "-" + ticket.runtimeId,
      "Fixture.app",
    );
    await NodeFSP.mkdir(bundle, { recursive: true, mode: 0o700 });
    expect(await read()).toBeUndefined();
    for (const change of [
      { generation: "old" },
      { reversible: false },
      { audit: "" },
      { expiresAt: 1 },
      { to: "2.0.0" },
      { runtimeId: "../../elsewhere" },
    ]) {
      await write(change);
      expect(await read()).toBeUndefined();
    }
    await write();
    const approved = await read();
    expect(approved?.executablePath).toBe(
      NodePath.join(await NodeFSP.realpath(bundle), "Contents/MacOS/Fixture"),
    );
    expect(await approved?.permitted()).toBe(true);
    for (const directory of [root, baseDir])
      for (const flag of ["STOP", "HOLD"]) {
        await NodeFSP.writeFile(NodePath.join(directory, flag), "");
        expect(await approved?.permitted()).toBe(false);
        expect(await read()).toBeUndefined();
        await NodeFSP.unlink(NodePath.join(directory, flag));
      }
    await NodeFSP.writeFile(NodePath.join(baseDir, "scope.json"), '{"changed":true}');
    expect(await approved?.permitted()).toBe(false);
    await NodeFSP.writeFile(NodePath.join(baseDir, "scope.json"), "{}");
    await NodeFSP.unlink(source);
    expect(await approved?.permitted()).toBe(false);
    await write();
    await NodeFSP.appendFile(file, " ");
    expect(await approved?.permitted()).toBe(false);
    expect(await read()).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await NodeFSP.rm(baseDir, { recursive: true, force: true });
  }
});
