// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Cross-process ticket expiration.  Disposable release supervisor.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { desktopBuildPins } from "./release-supervisor.ts";
import { serviceBuildKey } from "./lib/release-service-upgrade.ts";
import { measureInputs } from "./lib/release-command-transport.ts";
import { proofBytes, verifyProof } from "./lib/release-proof.ts";
import type { Request, Scope } from "./release-job.ts";

it("runs the driver under a real claim, reconciles signed work and rejects a held switch", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "supervisor-"));
  try {
    const at = (path: string) => NodePath.join(home, path);
    const cwd = at("source");
    NodeFS.mkdirSync(cwd);
    const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    git("init", "-q");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    const command = NodePath.join(import.meta.dirname, "release-supervisor.ts");
    const helper = at("helper");
    const keys = NodeCrypto.generateKeyPairSync("ed25519");
    NodeFS.writeFileSync(at("test.pem"), keys.privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    NodeFS.writeFileSync(
      helper,
      `#!/usr/bin/env node
const fs=require("node:fs"), home=process.env.HOME;
const {method,args,request}=JSON.parse(fs.readFileSync(0));
fs.appendFileSync(home+"/events",method+"\\n");
let value;
switch(method){
case "sample":value={state:"admit",sampledAt:Date.now(),expiresAt:Date.now()+5000,available:{bytes:90,millicores:90}};break;
case "checks":value={status:"done",evidence:"fixture",checks:{accepted:true,base:request.scope.base,testedTree:request.scope.testedTree,tests:"passed",typecheck:"passed",lint:"passed",comparison:"matched"}};break;
case "sign":value=require("node:crypto").sign(null,Buffer.from(args[0],"base64"),fs.readFileSync(home+"/test.pem")).toString("base64");break;
case "held":value=!fs.existsSync(home+"/owner");break;
case "serviceStatus":value=JSON.parse(fs.readFileSync(home+"/owner"));break;
case "launch":value=true;break;
case "status":value={running:request.scope.version};break;
case "session":value={reconnected:true,shellVersion:request.scope.version,serviceVersion:request.scope.version,serviceGeneration:fs.readFileSync(home+"/generation","utf8"),serviceAppId:"fixture",delivered:["queued-once"]};break;
default:process.exit(1)
}
process.stdout.write(JSON.stringify(value));`,
      { mode: 0o700 },
    );
    const supervisor = {
      command,
      inputs: [helper],
      operations: {
        ledger: at("claims.sqlite"),
        sample: helper,
        checks: helper,
        signer: helper,
        hosts: { local: helper },
      },
    };
    const service = NodeCrypto.generateKeyPairSync("ed25519");
    const root = at("service");
    NodeFS.mkdirSync(root, { mode: 0o700 });
    const target = {
      root,
      generation: "live",
      appId: "fixture",
      from: "0.0.138",
      audit: "reviewed",
    };
    const config = {
      ...supervisor,
      uiPublicKey: NodeCrypto.generateKeyPairSync("ed25519")
        .publicKey.export({ type: "spki", format: "pem" })
        .toString(),
      serviceUpgrade: {
        publicKey: service.publicKey.export({ type: "spki", format: "pem" }).toString(),
        hosts: { local: target },
      },
    };
    const scope: Scope = {
      supervisor: config,
      hosts: [
        {
          host: "local",
          platform: "darwin",
          arch: "arm64",
          runtime: "node",
          nativeModules: "fixture",
          systemLibraries: "fixture",
          role: "mini",
          installed: "0.0.139",
        },
      ],
      approval: "fixture",
      recovery: "test",
      destinations: ["local"],
      commit: git("rev-parse", "HEAD"),
      base: git("rev-parse", "HEAD"),
      testedTree: git("rev-parse", "HEAD^{tree}"),
      version: "0.0.140",
      notes: "fixture",
      linux: false,
      adapter: command,
      independent: {
        approvedAtMs: 1,
        publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
        inputsSha256: measureInputs(config, cwd),
      },
      peaks: Object.fromEntries(
        ["checks", "install"].map((p) => [p, { bytes: 1, millicores: 1 }]),
      ) as Scope["peaks"],
    };
    NodeFS.writeFileSync(at("scope.json"), JSON.stringify(scope));
    const request: Request = {
      directory: home,
      phase: "checks",
      action: "acquire",
      scope,
      acquisition: "one",
      residentBytes: 0,
      incrementalBytes: 1,
    };
    const call = (action: Request["action"], method: string, args: unknown[] = []) => {
      request.action = action;
      const result = NodeChildProcess.spawnSync(command, [method], {
        cwd,
        env,
        input: JSON.stringify({ request, method, args }),
        encoding: "utf8",
        timeout: 10000,
      });
      if (result.status !== 0) throw Error(result.stderr);
      return JSON.parse(result.stdout);
    };
    expect(call("acquire", "capacity").status).toBe("done");
    expect(call("inspect", "prepare").status).toBe("missing");
    const receipt = call("run", "prepare");
    expect(call("inspect", "prepare").status).toBe("uncertain");
    expect(() => call("run", "prepare")).toThrow("EEXIST");
    expect(() => call("run", "sign", ["bad"])).toThrow("Unrecognized");
    const signature = call("run", "sign", [proofBytes(request, receipt).toString("base64")]);
    const inspected = call("inspect", "prepare");
    expect(inspected.signature).toBe(signature);
    verifyProof(request, inspected);
    expect(call("release", "capacity").status).toBe("done");
    expect(() => call("inspect", "prepare")).toThrow("Missing active");
    request.phase = "install";
    request.acquisition = "two";
    expect(call("acquire", "capacity").status).toBe("done");
    expect(() => call("run", "stop", ["local", "attempt", "old"])).toThrow("blocked");
    const pins = desktopBuildPins(scope);
    expect(desktopBuildPins({ ...scope, supervisor }).T3CODE_DESKTOP_UI_PUBLIC_KEY).toBe("");
    expect(() =>
      desktopBuildPins({
        ...scope,
        supervisor: { ...config, uiPublicKey: config.serviceUpgrade.publicKey },
      }),
    ).toThrow("dedicated UI");
    expect(
      measureInputs({ ...config, uiPublicKey: config.serviceUpgrade.publicKey }, cwd),
    ).not.toBe(scope.independent!.inputsSha256);
    const configPath = NodePath.resolve(import.meta.dirname, "../apps/desktop/vite.config.ts");
    const packed = JSON.parse(
      NodeChildProcess.execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      const {default:config} = await import(process.argv[1]);
      const pins = config.pack.filter(p=>p.entry.includes("src/main.ts")||p.entry.includes("src/preload.ts")).map(p=>[JSON.parse(p.define.__T3CODE_DESKTOP_UI_PUBLIC_KEY__),JSON.parse(p.define.__CPLANE_SERVICE_UPGRADE_PUBLIC_KEY__)]);
      process.stdout.write(JSON.stringify(pins));
    `,
          configPath,
        ],
        { cwd, env: { ...env, ...pins }, encoding: "utf8" },
      ),
    );
    const expected = [config.uiPublicKey.trim(), config.serviceUpgrade.publicKey.trim()];
    expect(packed).toEqual([expected, expected]);
    expect(serviceBuildKey({ ...scope, supervisor })).toBe("");
    expect(serviceBuildKey(scope)).toBe(config.serviceUpgrade.publicKey.trim());
    expect(() =>
      serviceBuildKey({
        ...scope,
        supervisor: {
          ...config,
          serviceUpgrade: { ...config.serviceUpgrade, publicKey: scope.independent!.publicKey },
        },
      }),
    ).toThrow("dedicated");
    expect(measureInputs(supervisor, cwd)).not.toBe(scope.independent!.inputsSha256);
    const hashes = {
      sourceHash: "a".repeat(40),
      targetHash: "b".repeat(40),
      runtimeId: "1".repeat(24),
    };
    const owner = { ...target, ...hashes, host: "local", enabled: true, version: target.from };
    const update = (changes: Record<string, unknown>) =>
      NodeFS.writeFileSync(at("owner"), JSON.stringify({ ...owner, ...changes }));
    const ticket = Buffer.from(
      JSON.stringify({
        ...hashes,
        from: target.from,
        to: scope.version,
        appId: target.appId,
        generation: target.generation,
        audit: target.audit,
        host: "local",
        job: home,
        scopeSha256: NodeCrypto.createHash("sha256").update(JSON.stringify(scope)).digest("hex"),
        action: "upgrade-desktop-service",
        approval: scope.approval,
        reversible: true,
        expiresAt: Date.now() + 60000,
      }),
    );
    const file = at("service-upgrades/local/upgrade.json");
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, ticket, { mode: 0o600 });
    const launch = () => call("run", "launch", ["local", "attempt", scope.version]);
    update({});
    NodeFS.writeFileSync(file + ".sig", NodeCrypto.sign(null, ticket, keys.privateKey), {
      mode: 0o600,
    });
    expect(launch).toThrow("Invalid service signature");
    const signatureBytes = NodeCrypto.sign(null, ticket, service.privateKey);
    NodeFS.writeFileSync(file + ".sig", signatureBytes);
    for (const change of [
      { generation: "stale" },
      { enabled: false },
      { targetHash: "c".repeat(40) },
    ]) {
      update(change);
      expect(launch).toThrow("active owner");
    }
    update({});
    NodeFS.writeFileSync(at("service/HOLD"), "");
    expect(launch).toThrow("Service held");
    NodeFS.unlinkSync(at("service/HOLD"));
    expect(NodeFS.existsSync(at("service/upgrade.json"))).toBe(false);
    expect(launch()).toBe(true);
    NodeFS.writeFileSync(at("generation"), "live");
    expect(call("run", "session", ["local", "attempt"])).toMatchObject({
      reconnected: false,
      delivered: ["queued-once"],
    });
    NodeFS.writeFileSync(at("generation"), "replacement");
    expect(call("run", "session", ["local", "attempt"]).reconnected).toBe(true);
    expect(NodeFS.readFileSync(at("service/upgrade.json"))).toEqual(ticket);
    expect(NodeFS.readFileSync(at("service/upgrade.json.sig"))).toEqual(signatureBytes);
    expect(NodeFS.statSync(at("service/upgrade.json")).mode & 0o777).toBe(0o600);
    NodeFS.writeFileSync(at("STOP"), "");
    expect(() => call("run", "launch", ["local", "attempt", "old"])).toThrow("authority changed");
    expect(call("release", "capacity").status).toBe("done");
    const events = NodeFS.readFileSync(at("events"), "utf8").trim().split("\n");
    expect(events.filter((x) => x === "launch")).toHaveLength(1);
    expect(events.slice(0, 5)).toEqual(["sample", "checks", "sign", "sample", "held"]);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}, 60000);
