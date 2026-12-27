// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off cryptoRandomUUID:off preferSchemaOverJson:off - Drives real server processes from the outside, in real time.
/**
 * Real servers in throwaway homes. Nothing here can reach a live install: every
 * home must resolve inside the run folder, the environment is built from
 * scratch, and only processes this file spawned are ever signalled.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@cp/contracts";

const MARKER = ".message-delivery-sandbox";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rechecks observable state (a database row, a log line) until it holds. */
export async function until<A>(
  label: string,
  probe: () => A | undefined | null | false | Promise<A | undefined | null | false>,
  timeoutMs = 60_000,
): Promise<A> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${label}${last ? `: ${String(last)}` : ""}`);
    await sleep(100);
  }
}

/** Creates the folder that holds every home of one run. It must not exist yet. */
export function createRunRoot(path: string): string {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.mkdirSync(path);
  const root = NodeFS.realpathSync(path);
  NodeFS.writeFileSync(NodePath.join(root, MARKER), "");
  return root;
}

/**
 * Refuses any home that is not a real folder strictly inside a run folder, and
 * any home with content this run did not put there. Called before every start.
 */
export function assertSandboxHome(root: string, home: string, started: boolean): string {
  if (!NodeFS.existsSync(NodePath.join(root, MARKER)))
    throw new Error(`Refusing to start: ${root} is not a run folder.`);
  const real = NodeFS.realpathSync(home);
  const relative = NodePath.relative(NodeFS.realpathSync(root), real);
  if (relative === "" || relative.startsWith("..") || NodePath.isAbsolute(relative))
    throw new Error(`Refusing to start: ${real} is outside ${root}.`);
  if (!started && NodeFS.existsSync(NodePath.join(real, "userdata", "state.sqlite")))
    if (!NodeFS.existsSync(NodePath.join(real, MARKER)))
      throw new Error(`Refusing to start: ${real} already holds state.`);
  return real;
}

/** Marks a home whose database this run generated, so its first start is allowed. */
export const allowGeneratedState = (home: string) =>
  NodeFS.writeFileSync(NodePath.join(home, MARKER), "");

/** Only what a server needs to run. Nothing is inherited, so no token or state path can leak in. */
export function sandboxEnv(home: string): NodeJS.ProcessEnv {
  const dir = (name: string) => {
    const path = NodePath.join(home, name);
    NodeFS.mkdirSync(path, { recursive: true });
    return path;
  };
  return {
    PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: dir("home"),
    TMPDIR: dir("tmp"),
    XDG_CONFIG_HOME: dir("home/.config"),
    XDG_DATA_HOME: dir("home/.local/share"),
    XDG_CACHE_HOME: dir("home/.cache"),
    XDG_STATE_HOME: dir("home/.local/state"),
    XDG_RUNTIME_DIR: dir("run"),
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    // Usage analytics. `assertAnalyticsOff` proves that each build really reads these.
    CP_TELEMETRY_ENABLED: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_POSTHOG_HOST: "http://127.0.0.1:9",
    T3CODE_AGENT_LAUNCH_CHECK: "off",
    CPLANE_SCHEDULES_BACKEND: "dry-run",
  };
}

const ANALYTICS_PROBE = `
import { runtimeConfig } from "@cp/shared/runtimeConfig";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
const enabled = runtimeConfig("TELEMETRY_ENABLED", Config.Boolean).pipe(Config.withDefault(true));
process.stdout.write(String(Effect.runSync(enabled)));
`;

/**
 * Asks a build's own code whether usage analytics would run in this
 * environment, and once more without our variables, so that a renamed variable
 * cannot look like a disabled one.
 */
export function assertAnalyticsOff(build: string, env: NodeJS.ProcessEnv): string {
  const service = NodePath.join(build, "apps/server/src/telemetry/AnalyticsService.ts");
  if (!NodeFS.readFileSync(service, "utf8").includes('enabled: runtimeConfig("TELEMETRY_ENABLED"'))
    throw new Error(`Refusing to start: ${build} reads another analytics variable.`);
  const enabled = (environment: NodeJS.ProcessEnv) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", ANALYTICS_PROBE],
      { cwd: NodePath.join(build, "apps/server"), env: environment, encoding: "utf8" },
    );
  const { CP_TELEMETRY_ENABLED: _, T3CODE_TELEMETRY_ENABLED: __, ...without } = env;
  const answers = [enabled(env), enabled(without)];
  if (answers[0] !== "false" || answers[1] !== "true")
    throw new Error(`Refusing to start: analytics is not provably off in ${build}: ${answers}`);
  return `analytics off (enabled=${answers[0]}; without our variables it would be ${answers[1]})`;
}

/** The pid outside this run's process namespace, which is what the host's tools show. */
function hostPid(pid: number): string {
  const nested = NodeFS.readFileSync(`/proc/self/status`, "utf8");
  if (!/^NSpid:\t\d+\t/m.test(nested)) return String(pid);
  const siblings = NodeFS.readFileSync("/proc/thread-self/children", "utf8");
  for (const candidate of siblings.trim().split(" ")) {
    const status = NodeFS.readFileSync(`/proc/${candidate}/status`, "utf8");
    if (/^NSpid:.*\t(\d+)$/m.exec(status)?.[1] === String(pid)) return candidate;
  }
  return `unknown (${pid} inside the namespace)`;
}

const takenPorts = new Set<number>();
export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = NodeNet.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          typeof address === "object" && address
            ? resolve(address.port)
            : reject(new Error("no port")),
        );
      });
    });
    if (takenPorts.has(port)) continue;
    takenPorts.add(port);
    return port;
  }
}

const running = new Set<NodeChildProcess.ChildProcess>();
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

export interface ServerOptions {
  readonly root: string;
  readonly name: string;
  /** The checkout whose `apps/server/src/bin.ts` runs. */
  readonly build: string;
  readonly codexBinary: string;
  /** Measures the main thread and writes one JSON line per second to this file. */
  readonly probeFile?: string;
}

export class SandboxServer {
  readonly home: string;
  port = 0;
  environmentId = "";
  adminToken = "";
  startedAt = 0;
  readyAt = 0;
  private child: NodeChildProcess.ChildProcess | undefined;
  private started = false;
  private thaw: NodeJS.Timeout | undefined;
  private log = "";
  options: ServerOptions;

  constructor(options: ServerOptions) {
    this.options = options;
    this.home = NodePath.join(options.root, options.name);
    NodeFS.mkdirSync(NodePath.join(this.home, "userdata"), { recursive: true });
    const off = { enabled: false };
    NodeFS.writeFileSync(
      this.userdata("settings.json"),
      JSON.stringify({
        providers: {
          codex: { enabled: true, binaryPath: options.codexBinary },
          claudeAgent: off,
          cursor: off,
          grok: off,
          opencode: off,
          antigravity: off,
          muse: off,
        },
      }),
    );
  }

  get name() {
    return this.options.name;
  }
  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }
  get logText() {
    return this.log;
  }
  userdata(...parts: Array<string>) {
    return NodePath.join(this.home, "userdata", ...parts);
  }

  /** Starts, or starts again on the same home and port. */
  async start(): Promise<void> {
    const home = assertSandboxHome(this.options.root, this.home, this.started);
    if (this.child) throw new Error(`${this.name} is already running`);
    this.port ||= await freePort();
    const env = sandboxEnv(home);
    const logStart = this.log.length;
    this.startedAt = Date.now();
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ...(this.options.probeFile
          ? ["--import", NodePath.join(import.meta.dirname, "loopProbe.mjs")]
          : []),
        NodePath.join(this.options.build, "apps/server/src/bin.ts"),
        "--base-dir",
        home,
        "--port",
        String(this.port),
        "--host",
        "127.0.0.1",
        "--no-browser",
      ],
      {
        cwd: home,
        env: this.options.probeFile
          ? { ...env, MESSAGE_DELIVERY_PROBE_FILE: this.options.probeFile }
          : env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.child = child;
    this.started = true;
    running.add(child);
    NodeFS.appendFileSync(
      NodePath.join(NodePath.dirname(this.options.root), "servers.log"),
      `${new Date(this.startedAt).toISOString()} pid=${hostPid(child.pid!)} home=${home} build=${this.options.build}\n`,
    );
    const onOutput = (chunk: Buffer) => {
      this.log += String(chunk);
      NodeFS.appendFileSync(NodePath.join(this.home, "server.log"), chunk);
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
    child.once("exit", () => running.delete(child));
    const credential = await until(
      `${this.name} to start`,
      () => {
        if (child.exitCode !== null)
          throw new Error(`exited with ${child.exitCode}: ${this.log.slice(-2000)}`);
        return /pairingUrl: \S+#token=([A-Za-z0-9]+)/.exec(this.log.slice(logStart))?.[1];
      },
      180_000,
    );
    this.readyAt = Date.now();
    const descriptor = await fetch(`${this.baseUrl}/.well-known/t3/environment`);
    this.environmentId = ((await descriptor.json()) as { environmentId: string }).environmentId;
    if (this.adminToken) return;
    const response = await fetch(`${this.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        scope:
          "orchestration:read orchestration:operate terminal:operate review:write relay:read access:read access:write relay:write",
        client_label: "Message delivery harness",
      }),
    });
    if (!response.ok) throw new Error(`Token exchange failed: ${await response.text()}`);
    this.adminToken = ((await response.json()) as { access_token: string }).access_token;
  }

  /**
   * Lets the server run in slices of a few milliseconds until `reached` holds while it stands
   * still, then sends the signal. Resolves false if the server ran past that point.
   */
  async stopWhen(
    reached: () => boolean,
    missed: () => boolean,
    signal: "SIGKILL" | "SIGTERM",
  ): Promise<boolean> {
    const child = this.child;
    if (!child) throw new Error(`${this.name} is not running`);
    const end = performance.now() + 30_000;
    while (performance.now() < end) {
      child.kill("SIGSTOP");
      let found = false;
      try {
        found = reached();
      } catch {
        // The database can be locked at the moment the server stands still.
      }
      if (found) {
        const stopped = this.kill(signal);
        if (signal !== "SIGKILL") child.kill("SIGCONT");
        await stopped;
        return true;
      }
      child.kill("SIGCONT");
      if (missed()) return false;
      await sleep(1);
    }
    return false;
  }

  /** Stops the server the way an update does and starts another build on the same data. */
  async upgrade(build: string): Promise<void> {
    await this.kill("SIGTERM");
    this.options = { ...this.options, build };
    await this.start();
  }

  /** SIGSTOP now, SIGCONT after `ms`. Returns when the process has been resumed. */
  freeze(ms: number): Promise<void> {
    const child = this.child;
    if (!child) throw new Error(`${this.name} is not running`);
    child.kill("SIGSTOP");
    return new Promise((resolve) => {
      this.thaw = setTimeout(() => {
        child.kill("SIGCONT");
        resolve();
      }, ms);
    });
  }

  async kill(signal: "SIGKILL" | "SIGTERM" = "SIGKILL"): Promise<void> {
    const child = this.child;
    this.child = undefined;
    clearTimeout(this.thaw);
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill(signal);
    const force = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await exited;
    clearTimeout(force);
  }

  /** Reads the server's own database without ever writing to it. */
  query<Row>(sql: string, ...params: Array<string | number>): Array<Row> {
    return this.read(2000, sql, params);
  }
  /** The same, but gives up at once when the database is locked. */
  peek<Row>(sql: string, ...params: Array<string | number>): Array<Row> {
    return this.read(0, sql, params);
  }
  private read<Row>(busyMs: number, sql: string, params: Array<string | number>): Array<Row> {
    const db = new NodeSqlite.DatabaseSync(this.userdata("state.sqlite"), { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${busyMs}`);
      return db.prepare(sql).all(...params) as Array<Row>;
    } finally {
      db.close();
    }
  }

  async dispatch(command: Record<string, unknown>): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/orchestration/dispatch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ commandId: `harness:${crypto.randomUUID()}`, ...command }),
    });
    if (!response.ok)
      throw new Error(`${String(command.type)} on ${this.name}: ${await response.text()}`);
  }
}
