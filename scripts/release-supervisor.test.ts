// @effect-diagnostics nodeBuiltinImport:off - Disposable release supervisor.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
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
case "held":value=true;break;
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
    const scope: Scope = {
      supervisor,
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
        inputsSha256: measureInputs(supervisor, cwd),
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
    NodeFS.writeFileSync(at("STOP"), "");
    expect(() => call("run", "launch", ["local", "attempt", "old"])).toThrow("authority changed");
    expect(call("release", "capacity").status).toBe("done");
    expect(NodeFS.readFileSync(at("events"), "utf8").trim().split("\n")).toEqual([
      "sample",
      "checks",
      "sign",
      "sample",
      "held",
    ]);
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}, 60000);
