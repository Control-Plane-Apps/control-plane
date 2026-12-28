// @effect-diagnostics nodeBuiltinImport:off - Exercise the native boundary with real files in isolated fixtures.
import * as NodeAssert from "node:assert/strict";
import { assert, it } from "@effect/vitest";
import * as NodeNet from "node:net";
import * as NodeHttp from "node:http";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import { PRIMARY_INSTANCE_ID } from "./DesktopBackendManager.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as Option from "effect/Option";
import {
  contact,
  serviceRoot,
  serveControl,
  writerPresent,
  acquireWriter,
} from "@cp/shared/independentService";
import {
  connectIndependent,
  discoverOwner,
  verifiedServerVersion,
  makeIndependentInstance,
  type ServiceLaunch,
} from "./IndependentBackend.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime
it.skipIf(process.platform === "win32")(
  "authenticates a live writer and ignores stale discovery without retrying a held delivery",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-owner-"));
    const writer = acquireWriter(root)!;
    let grants = 0;
    let resumes = 0;
    let shutdowns = 0;
    const control = await serveControl(
      root,
      {
        port: 3773,
        host: "127.0.0.1",
        appId: "fixture",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      "1.2.3",
      {
        credential: () => "fixture-" + ++grants,
        drain: async () => "blocked",
        resume: async () => {
          resumes++;
        },
        shutdown: () => {
          shutdowns++;
        },
      },
    );
    try {
      assert.isUndefined(acquireWriter(root));
      control.markReady();
      const first = await contact(root, "attach");
      const second = await contact(root, "attach");
      assert.notEqual(first.credential, second.credential);
      assert.isNull(await verifiedServerVersion(root, first));
      assert.equal(await verifiedServerVersion(root, second), "1.2.3");
      const renewed = await contact(root, "renew", second.lease);
      assert.equal(renewed.credential, "fixture-3");
      assert.isUndefined(renewed.lease);
      assert.equal(await verifiedServerVersion(root, second), "1.2.3");
      await NodeAssert.rejects(contact(root, "renew", first.lease), /unavailable/);
      assert.equal((await contact(root, "retire", second.lease)).result, "blocked");
      assert.equal(resumes, 1);
      assert.equal(shutdowns, 0);
      assert.equal((await discoverOwner(root))?.generation, second.generation);
      assert.equal(grants, 3);
    } finally {
      control.close();
      writer.close();
      try {
        assert.isUndefined(await discoverOwner(root));
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }
  },
);

// A disposable Node executable stands in for Electron's RUN_AS_NODE mode.
// The stream, receipt endpoint, readiness response and idle probe are simulated.
const service = new URL("../../../server/src/desktopService.ts", import.meta.url).href;
const shared = new URL("../../../../packages/shared/src/independentService.ts", import.meta.url)
  .href;
const fixture = `
import {registerDrain} from "${new URL("./serviceDrain.ts", service).href}";
import {ownDesktopService} from "${service}";
import {createServer} from "node:net";
import {createRequire} from "node:module";
import {readBootstrapEnvelope} from "${new URL("./bootstrap.ts", service).href}";
import {DesktopBackendBootstrap} from "${new URL("../../contracts/src/desktopBootstrap.ts", shared).href}";
import {join} from "node:path";
import {existsSync,rmSync} from "node:fs";
setTimeout(()=>process.exit(2),15000);
const resolve=createRequire("${service}").resolve;
const Effect=await import(resolve("effect/Effect"));
const input=(await Effect.runPromise(readBootstrapEnvelope(DesktopBackendBootstrap,3))).value;
const config=await ownDesktopService({...input,baseDir:input.t3Home},process.platform);
let grant="",ticks=0;
const receipts=new Map();
config.registerDesktopGrant(t=>{grant=t;});
registerDrain(async()=>existsSync(join(input.t3Home,"idle")));
setInterval(()=>ticks++,5);
const crash=join(input.t3Home,"crash");
setInterval(()=>{if(existsSync(crash)){rmSync(crash);process.kill(process.pid,"SIGKILL");}},25);
rmSync(join(input.t3Home,"mock.sock"),{force:true});
createServer(socket=>socket.once("data",data=>{
 const {credential,id}=JSON.parse(data);
 if(credential!==grant)return socket.destroy();
 if(id==="subscribe"){const timer=setInterval(()=>socket.write(String(ticks)+"\\n"),10);socket.on("close",()=>clearInterval(timer));return;}
 if(!receipts.has(id))receipts.set(id,receipts.size+1);
 socket.end(JSON.stringify({ticks,receipt:receipts.get(id),effects:receipts.size}));
})).listen(join(input.t3Home,"mock.sock"),()=>config.markDesktopServiceReady());
`;

const client = `
import {contact} from "${shared}";
import {connect} from "node:net";
import {join} from "node:path";
const home=process.argv[1];
const {credential,pid}=await contact(join(home,"desktop-service"),"attach");
const socket=connect(join(home,"mock.sock"));
socket.write(JSON.stringify({credential,id:"retry-1"}));
let data="";
for await(const chunk of socket)data+=chunk;
console.log(JSON.stringify({...JSON.parse(data),pid}));
if(process.argv[2]==="hold")setTimeout(()=>process.exit(1),8000);
`;

// oxlint-disable-next-line t3code/no-global-process-runtime
it.skipIf(process.platform !== "darwin")(
  "reattaches after desktop death and fences upgrades",
  async () => {
    const home = await NodeFSP.mkdtemp(
      NodePath.join(await NodeFSP.realpath(NodeOS.tmpdir()), "is-"),
    );
    const root = serviceRoot(home);
    const executablePath = NodePath.join(home, "Fixture.app/Contents/MacOS/Fixture");
    const entryPath = NodePath.join(home, "Fixture.app/Contents/Resources/fixture.mjs");
    const http = NodeHttp.createServer((_, response) => response.end("ok"));
    http.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(http, "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw Error("Missing test port");
    const { port } = address;
    const config = {
      executablePath,
      entryPath,
      cwd: home,
      args: [],
      httpBaseUrl: new URL("http://127.0.0.1:" + port),
      env: { HOME: home },
      extendEnv: false,
      preflightFailure: Option.none(),
      captureOutput: false,
      bootstrapDelivery: "fd3" as const,
      bootstrap: {
        mode: "desktop" as const,
        noBrowser: true,
        t3Home: home,
        port,
        host: "127.0.0.1",
        appId: "test",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        desktopBootstrapToken: "fixture",
      },
    };
    const launch: ServiceLaunch = { root, version: "1" };
    const opts = { cwd: home, env: { HOME: home } };
    const scope = (update: boolean | "failed-startup") =>
      // Each simulated app owns a separate root runtime with real OS time.
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const instance = yield* makeIndependentInstance(
              {
                id: PRIMARY_INSTANCE_ID,
                label: Effect.succeed("test"),
                configResolve: Effect.succeed(config),
              },
              launch,
            );
            assert.isNull(launch.serverVersion?.());
            yield* instance.start;
            assert.equal(launch.serverVersion?.(), "1");
            const active = yield* instance.currentConfig;
            assert.isTrue(Option.isSome(active));
            if (update === "failed-startup") return;
            const credential = Option.map(active, (it) => it.bootstrap.desktopBootstrapToken);
            assert.isTrue(yield* instance.renewCredential);
            const renewed = yield* instance.currentConfig;
            assert.isTrue(Option.isSome(renewed));
            assert.notDeepEqual(
              Option.map(renewed, (it) => it.bootstrap.desktopBootstrapToken),
              credential,
            );
            assert.equal(launch.serverVersion?.(), "1");
            if (update) yield* instance.prepareForUpdate;
            yield* instance.stop({ preserveOwner: true });
            assert.isNull(launch.serverVersion?.());
          }),
        ).pipe(Effect.provide(NodeHttpClient.layerUndici)),
      );
    try {
      await NodeFSP.mkdir(NodePath.dirname(executablePath), { recursive: true });
      await NodeFSP.mkdir(NodePath.dirname(entryPath), { recursive: true });
      await NodeFSP.writeFile(executablePath, '#!/bin/sh\nexec "' + process.execPath + '" "$@"\n', {
        mode: 0o755,
      });
      await NodeFSP.writeFile(entryPath, fixture);
      const [a, b] = await Promise.all([
        connectIndependent(config, launch),
        connectIndependent(config, launch),
      ]);
      assert.equal(a.pid, b.pid);
      assert.isUndefined(acquireWriter(root));
      await NodeAssert.rejects(contact(root, "attach", "", 99), /Incompatible/);
      const keyPath = NodePath.join(root, "key");
      const key = await NodeFSP.readFile(keyPath);
      try {
        await NodeFSP.writeFile(keyPath, Buffer.alloc(32));
        await NodeAssert.rejects(contact(root, "attach"), /authentication failed/);
      } finally {
        await NodeFSP.writeFile(keyPath, key);
      }
      await scope(false);
      assert.equal(await verifiedServerVersion(root, await discoverOwner(root)), "1");
      await scope(true);
      await scope("failed-startup");
      assert.equal((await contact(root)).pid, a.pid);
      await NodeAssert.rejects(
        connectIndependent(
          { ...config, bootstrap: { ...config.bootstrap, appId: "wrong" } },
          launch,
        ),
        /differs/,
      );
      const phone = NodeNet.connect(NodePath.join(home, "mock.sock"));
      const ticks: number[] = [];
      phone.on("data", (chunk) => ticks.push(...String(chunk).trim().split("\n").map(Number)));
      const subscribed = await contact(root, "attach");
      phone.write(JSON.stringify({ credential: subscribed.credential, id: "subscribe" }));
      await NodeEvents.EventEmitter.once(phone, "data");
      const first = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", client, home, "hold"],
        opts,
      );
      const exited = NodeEvents.EventEmitter.once(first, "exit");
      const firstReply = await Promise.race([
        NodeEvents.EventEmitter.once(first.stdout, "data"),
        exited.then(() => {
          throw Error("Fixture desktop exited before replying");
        }),
      ]);
      const before = JSON.parse(String(firstReply[0]));
      first.kill("SIGKILL");
      await exited;
      const start = performance.now();
      const second = await NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        ["--input-type=module", "-e", client, home],
        opts,
      );
      const after = JSON.parse(second.stdout);
      // @effect-diagnostics-next-line globalConsole:off - Record measured native reattach latency in the test log.
      console.log(
        "Service reattach ms",
        Math.round(performance.now() - start),
        "stream ticks",
        before.ticks,
        after.ticks,
      );
      assert.isTrue(ticks.some((n) => n > before.ticks && n < after.ticks));
      assert.isFalse(phone.destroyed);
      phone.end();
      assert.equal(before.pid, a.pid);
      assert.equal(after.pid, a.pid);
      assert.isAbove(after.ticks, before.ticks);
      assert.equal(after.receipt, before.receipt);
      assert.equal(after.effects, 1);
      await NodeAssert.rejects(contact(root, "quit", a.lease), /unavailable/);
      const next = {
        root,
        version: "2",
        upgradeFrom: async () => ({
          version: "1",
          executablePath,
          entryPath,
          verify: async () => {},
          permitted: async () => true,
        }),
      };
      const busy = await connectIndependent(config, next);
      assert.equal(busy.pid, a.pid);
      await NodeFSP.writeFile(NodePath.join(home, "idle"), "");
      // Broken staged candidate leaves the verified owner running even when idle.
      await NodeAssert.rejects(
        connectIndependent({ ...config, entryPath: entryPath + ".missing" }, next),
      );
      assert.equal((await contact(root)).generation, a.generation);
      const broken = NodePath.join(NodePath.dirname(entryPath), "broken.mjs");
      await NodeFSP.writeFile(broken, "process.exit(1)");
      const restored = await connectIndependent({ ...config, entryPath: broken }, next);
      assert.equal(restored.version, "1");
      assert.notEqual(restored.generation, a.generation);
      const upgraded = await connectIndependent(config, next);
      assert.notEqual(upgraded.generation, a.generation);
      assert.equal(upgraded.version, "2");
      assert.isNull(await verifiedServerVersion(root, a));
      assert.equal(await verifiedServerVersion(root, upgraded), "2");
      // An unclean death leaves stale key and socket files. Only the kernel
      // transaction determines whether the home can acquire another writer.
      await NodeFSP.writeFile(NodePath.join(home, "crash"), "");
      for (let i = 0; i < 100 && writerPresent(root); i++) await NodeTimersPromises.setTimeout(20);
      assert.isFalse(writerPresent(root));
      const recovered = await connectIndependent(config, launch);
      assert.notEqual(recovered.generation, upgraded.generation);
      await scope(false);
      assert.equal(await verifiedServerVersion(root, await discoverOwner(root)), "1");
    } finally {
      http.close();
      if (writerPresent(root)) {
        const active = await contact(root, "attach").catch(() => undefined);
        if (active) await contact(root, "quit", active.lease);
        for (let i = 0; i < 800 && writerPresent(root); i++)
          await NodeTimersPromises.setTimeout(20);
      }
      assert.isFalse(writerPresent(root));
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
  25000,
);

it("shares the writer across home aliases and rejects separate userdata links", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cp-alias-"));
  const home = NodePath.join(dir, "home");
  const alias = NodePath.join(dir, "alias");
  const other = NodePath.join(dir, "other");
  try {
    await NodeFSP.mkdir(NodePath.join(home, "userdata"), { recursive: true });
    await NodeFSP.symlink(home, alias, "junction");
    await NodeFSP.mkdir(other);
    await NodeFSP.symlink(
      NodePath.join(home, "userdata"),
      NodePath.join(other, "userdata"),
      "junction",
    );
    const writer = acquireWriter(serviceRoot(home))!;
    try {
      assert.isUndefined(acquireWriter(serviceRoot(alias)));
      assert.throws(() => serviceRoot(other), /single home/);
    } finally {
      writer.close();
    }
    assert.isFalse(writerPresent(serviceRoot(alias)));
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
