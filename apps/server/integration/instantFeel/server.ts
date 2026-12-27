// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off preferSchemaOverJson:off - starts and watches real processes.
/** Starts a built server on a copy of the fixture, with stand-ins for everything it would call. */
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { agentMachineSecretName } from "../../src/agentMachines/machineToken.ts";
import type { InstantFeelFixture } from "../InstantFeelFixture.integration.ts";
import { dropFileCache } from "../LargeDatabaseColdFile.integration.ts";
import type { LateTick, ProcessUsage } from "./report.ts";

const beside = (file: string) => NodeURL.fileURLToPath(new URL(file, import.meta.url));
const READY_TIMEOUT_MS = 120_000;

/** Answers the reads of the pull request sync. Every tenth pull request changes each minute. */
const GH_STUB = `#!/bin/sh
sleep 0.3
if [ "$1 $2" = "pr view" ]; then
  state=OPEN; merged=null; repository=synthetic/project
  [ "$3" -gt 40 ] && { state=MERGED; merged='"2026-12-19T12:00:00Z"'; }
  for value in "$@"; do case "$value" in */*/*) repository=\${value#*/};; */*) repository=$value;; esac; done
  updated=2026-12-20T11:00:00Z
  [ $(($3 % 10)) -eq 0 ] && updated=$(date -u +2026-12-20T11:%M:00Z)
  printf '{"number":%s,"title":"Synthetic change %s","url":"https://github.com/%s/pull/%s","state":"%s","isDraft":false,"baseRefName":"main","headRefName":"change-%s","updatedAt":"%s","createdAt":"2026-12-18T12:00:00Z","mergedAt":%s,"closedAt":%s,"author":{"login":"synthetic"},"additions":10,"deletions":2,"changedFiles":3,"body":"","isCrossRepository":false}' \\
    "$3" "$3" "$repository" "$3" "$state" "$3" "$updated" "$merged" "$merged"
  exit 0
fi
if [ "$1 $2" = "api rate_limit" ]; then
  printf '{"data":{"rateLimit":{"cost":1,"limit":5000,"remaining":4900,"resetAt":"2027-06-01T00:00:00Z"}}}'
  exit 0
fi
case "$*" in *stacks*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;; esac
echo "[]"
`;

export interface RunningServer {
  readonly url: string;
  readonly token: string;
  readonly home: string;
  readonly database: string;
  /** From the start of the process to its first answer. */
  readonly startupMs: number;
  /** When that was, on this process's clock. */
  readonly readyAt: number;
  readonly inspectorUrl: string | null;
  /** The time on the server's clock. */
  readonly now: () => number;
  readonly lateTicks: ReadonlyArray<LateTick>;
  /** One reading a second, oldest first. */
  readonly usage: ReadonlyArray<ProcessUsage>;
  /** When the server replaced `remote-agents.json`, on its own clock. */
  readonly registrySaves: ReadonlyArray<number>;
  /** MCP endpoints of the agents that are at work, by Project folder. */
  readonly mcpSessions: () => ReadonlyArray<McpSession>;
  readonly stop: () => Promise<void>;
}

export interface McpSession {
  readonly cwd: string;
  readonly url: string;
  readonly authorization: string;
}

const freePort = async () => {
  const probe = NodeNet.createServer().listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(probe, "listening");
  const address = probe.address();
  probe.close();
  await NodeEvents.EventEmitter.once(probe, "close");
  if (address === null || typeof address === "string") throw new Error("No free port");
  return address.port;
};

/** Starts a process that never outlives this one, however this one ends. */
function spawnOwned(
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptions,
): NodeChildProcess.ChildProcess {
  const child = NodeChildProcess.spawn(process.execPath, args, options);
  const end = () => child.kill("SIGKILL");
  process.once("exit", end);
  child.once("exit", () => process.off("exit", end));
  return child;
}

/** Ends a process this run started, by its own handle. */
async function stopProcess(child: NodeChildProcess.ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = NodeEvents.EventEmitter.once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}

function prepareHome(fixture: InstantFeelFixture, home: string) {
  const state = NodePath.join(home, "userdata");
  const tools = NodePath.join(home, "tools");
  for (const folder of [NodePath.join(state, "secrets"), tools]) {
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  const database = NodePath.join(state, "state.sqlite");
  // Instant where the filesystem shares blocks between copies.
  NodeFS.copyFileSync(fixture.database, database, NodeFS.constants.COPYFILE_FICLONE);
  NodeFS.copyFileSync(fixture.registry, NodePath.join(state, "remote-agents.json"));
  NodeFS.writeFileSync(NodePath.join(tools, "gh"), GH_STUB, { mode: 0o755 });
  const agent = NodePath.join(tools, "cursor-agent");
  NodeFS.writeFileSync(agent, `#!/bin/sh\nexec node ${beside("./stubAgent.ts")} "$@"\n`, {
    mode: 0o755,
  });
  NodeFS.symlinkSync(process.execPath, NodePath.join(tools, "node"));
  // No test may reach a real host, so git and every proxy-aware client get a dead proxy.
  const gitConfig = NodePath.join(home, "gitconfig");
  NodeFS.writeFileSync(
    gitConfig,
    "[user]\nname = Synthetic\nemail = synthetic@example.test\n[http]\nproxy = http://127.0.0.1:9\n",
  );
  const env: Record<string, string> = {
    PATH: `${tools}:/usr/bin:/bin`,
    HOME: home,
    LANG: "C.UTF-8",
    TMPDIR: NodePath.join(home, "tmp"),
    CP_TELEMETRY_ENABLED: "false",
    T3CODE_TELEMETRY_ENABLED: "false",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_SSH_COMMAND: "false",
    GIT_TERMINAL_PROMPT: "0",
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    INSTANT_FEEL_NOW_MS: String(fixture.manifest.nowMs),
    INSTANT_FEEL_MCP_LOG: NodePath.join(home, "mcp.ndjson"),
  };
  NodeFS.mkdirSync(env.TMPDIR!);

  const db = new NodeSqlite.DatabaseSync(database);
  try {
    const move = db.prepare(
      "UPDATE projection_projects SET workspace_root = ? WHERE project_id = ?",
    );
    for (const [index, project] of fixture.manifest.projects.entries()) {
      const root = NodePath.join(home, "projects", String(index + 1));
      NodeFS.mkdirSync(root, { recursive: true });
      const git = (...args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd: root, env, stdio: "ignore" });
      git("init", "--quiet", "--initial-branch=main");
      git("commit", "--quiet", "--allow-empty", "--message=Synthetic");
      git("remote", "add", "origin", `https://github.com/${project.repository}.git`);
      move.run(root, project.id);
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return { state, database, agent, env };
}

/** A fresh copy is in memory only in part, so both cases need work. */
function setCache(database: string, cache: "cold" | "warm", platform: string) {
  const db = new NodeSqlite.DatabaseSync(database);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  if (cache === "cold") {
    const drop = dropFileCache(database, platform);
    if (drop.kind === "failed") throw new Error(`Not a cold run: ${drop.reason}`);
    if (drop.residentBytes > 0) {
      throw new Error(`Not a cold run: ${drop.residentBytes} bytes are still in memory`);
    }
    return;
  }
  const file = NodeFS.openSync(database, "r");
  const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
  while (NodeFS.readSync(file, chunk) > 0);
  NodeFS.closeSync(file);
}

/** Starts the stand-ins and the server, and waits until the server answers. */
export async function startServer(input: {
  readonly fixture: InstantFeelFixture;
  readonly home: string;
  readonly entry: string;
  readonly profile: boolean;
  /** Whether the database is in the system's memory at the start. */
  readonly cache: "cold" | "warm";
  readonly platform: string;
}): Promise<RunningServer> {
  const { fixture, home } = input;
  const { state, database, agent, env } = prepareHome(fixture, home);
  const { machines, nowMs } = fixture.manifest;

  const stubs = spawnOwned(
    [beside("./stubMachines.ts"), JSON.stringify({ registry: fixture.registry, machines, nowMs })],
    { env, stdio: ["pipe", "pipe", "inherit"] },
  );
  try {
    const [line] = await NodeEvents.EventEmitter.once(
      NodeReadline.createInterface({ input: stubs.stdout! }),
      "line",
    );
    const ports = JSON.parse(String(line)) as Record<string, number>;
    for (const machine of machines) {
      NodeFS.writeFileSync(
        NodePath.join(state, "secrets", `${agentMachineSecretName(machine.id)}.bin`),
        JSON.stringify({
          token: "synthetic",
          expiresAt: new Date(nowMs + 90 * 86_400_000).toISOString(),
        }),
        { mode: 0o600 },
      );
    }
    const off = { enabled: false };
    NodeFS.writeFileSync(
      NodePath.join(state, "settings.json"),
      JSON.stringify({
        providers: {
          codex: off,
          claudeAgent: off,
          grok: off,
          opencode: off,
          antigravity: off,
          muse: off,
          cursor: { enabled: true, binaryPath: agent },
        },
        // A machine that was running has settled what was due, so none of that falls in a run.
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: false,
        agentPlacement: {
          machines: Object.fromEntries(
            machines.map((machine) => [
              machine.id,
              {
                label: machine.label,
                baseUrl: `http://127.0.0.1:${ports[machine.id]}`,
                enabled: true,
              },
            ]),
          ),
        },
      }),
    );

    const preload = `--import=${NodeURL.pathToFileURL(beside("./serverPreload.ts")).href}`;
    const token = NodeChildProcess.execFileSync(
      process.execPath,
      [preload, input.entry, "auth", "session", "issue", "--base-dir", home, "--token-only"],
      { cwd: home, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ).trim();

    setCache(database, input.cache, input.platform);
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const log = NodeFS.openSync(NodePath.join(home, "server.out"), "w");
    const started = performance.now();
    const server = spawnOwned(
      [
        ...(input.profile ? ["--inspect=127.0.0.1:0"] : []),
        preload,
        input.entry,
        "serve",
        "--host=127.0.0.1",
        `--port=${port}`,
        `--base-dir=${home}`,
      ],
      {
        cwd: home,
        env: { ...env, INSTANT_FEEL_PROBE: "1" },
        stdio: ["ignore", log, "pipe", "pipe"],
      },
    );
    NodeFS.closeSync(log);
    const lateTicks: Array<LateTick> = [];
    const usage: Array<ProcessUsage> = [];
    const registrySaves: Array<number> = [];
    let offsetMs = 0;
    NodeReadline.createInterface({ input: server.stdio[3] as NodeJS.ReadableStream }).on(
      "line",
      (text) => {
        const report = JSON.parse(text) as
          | LateTick
          | { readonly offsetMs: number }
          | { readonly usage: ProcessUsage };
        if ("offsetMs" in report) offsetMs = report.offsetMs;
        else if ("usage" in report) usage.push(report.usage);
        else lateTicks.push(report);
      },
    );
    // The server writes a new file and renames it over the old one, once per save.
    const watcher = NodeFS.watch(state, (type, file) => {
      if (type === "rename" && file === "remote-agents.json") {
        registrySaves.push(Date.now() + offsetMs);
      }
    });
    let inspectorUrl: string | null = null;
    let errors = "";
    NodeReadline.createInterface({ input: server.stderr! }).on("line", (text) => {
      inspectorUrl ??= /ws:\/\/\S+/.exec(text)?.[0] ?? null;
      errors = `${errors}${text}\n`.slice(-4_000);
    });

    const stop = async () => {
      watcher.close();
      await stopProcess(server);
      await stopProcess(stubs);
    };
    while (true) {
      const isUp = await fetch(`${url}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(2_000),
      }).then(
        (response) => response.ok,
        () => false,
      );
      if (isUp) break;
      if (server.exitCode !== null || performance.now() - started > READY_TIMEOUT_MS) {
        await stop();
        throw new Error(`The server did not start. See ${home}/server.out\n${errors}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const readyAt = performance.now();
    return {
      url,
      token,
      home,
      database,
      startupMs: readyAt - started,
      readyAt,
      get inspectorUrl() {
        return inspectorUrl;
      },
      now: () => Date.now() + offsetMs,
      lateTicks,
      usage,
      registrySaves,
      mcpSessions: () => {
        const file = env.INSTANT_FEEL_MCP_LOG!;
        if (!NodeFS.existsSync(file)) return [];
        return NodeFS.readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((text) => {
            const { cwd, server: mcp } = JSON.parse(text) as {
              cwd: string;
              server: { url: string; headers: ReadonlyArray<{ name: string; value: string }> };
            };
            const authorization = mcp.headers.find((header) => header.name === "Authorization");
            return { cwd, url: mcp.url, authorization: authorization?.value ?? "" };
          });
      },
      stop,
    };
  } catch (cause) {
    await stopProcess(stubs);
    throw cause;
  }
}
