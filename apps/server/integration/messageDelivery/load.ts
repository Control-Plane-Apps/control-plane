// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off preferSchemaOverJson:off - Measures real servers in real time.
/**
 * What the home server's main thread pays for linked agents: idle with many of
 * them, during a burst of sends, and while starting on a large made-up database.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import {
  type FixtureSize,
  generateFixture,
  readFixtureManifest,
} from "../LargeDatabaseFixture.integration.ts";
import { occupyWorker } from "./message.ts";
import { callTool, FakeProvider } from "./provider.ts";
import { allowGeneratedState, createRunRoot, SandboxServer, sleep, until } from "./sandbox.ts";
import { World } from "./world.ts";

const LINKED_AGENTS = 150;
const BURST = 40;
const BURST_AT_ONCE = 8;
const IDLE_MS = 30_000;
const SEED = 1;

interface Sample {
  readonly at: number;
  readonly span: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
  readonly cpuMs: number;
  readonly busyMs: number;
  readonly rssMb: number;
}

function summarize(file: string, phase: string, from: number, to: number) {
  const samples = NodeFS.readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Sample)
    // A sample covers the span before it, so a long stall belongs to the phase it ended in.
    .filter((sample) => sample.at > from && sample.at - sample.span < to);
  const sum = (pick: (sample: Sample) => number) =>
    samples.reduce((total, sample) => total + pick(sample), 0);
  // The first sample also covers loading the program, which the delay monitor cannot see.
  const stall = (sample: Sample) => Math.max(sample.max, sample.span - 1000);
  const max = (pick: (sample: Sample) => number) => Math.max(0, ...samples.map(pick));
  const span = sum((sample) => sample.span) || 1;
  const p99s = samples.map((sample) => sample.p99).sort((a, b) => a - b);
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    phase,
    seconds: round((to - from) / 1000),
    "cpu %": round((sum((sample) => sample.cpuMs) / span) * 100),
    "cpu seconds": round(sum((sample) => sample.cpuMs) / 1000),
    "loop busy %": round((sum((sample) => sample.busyMs) / span) * 100),
    "delay p99 ms (median second)": round(p99s[Math.floor(p99s.length / 2)] ?? 0),
    "delay max ms": round(max(stall)),
    "seconds with delay > 100 ms": samples.filter((sample) => stall(sample) > 100).length,
    "memory MB": Math.round(max((sample) => sample.rssMb)),
  };
}

/** Real threads on the peer, and records of them at home copied from a real agent's. */
async function addLinkedAgents(world: World): Promise<ReadonlyArray<string>> {
  const createdAt = new Date().toISOString();
  const ids = Array.from({ length: LINKED_AGENTS }, (_, index) => `linked-agent-${index}`);
  for (const [index, threadId] of ids.entries())
    await world.peer.dispatch({
      type: "thread.create",
      threadId,
      projectId: world.project,
      title: `Linked agent ${index}`,
      modelSelection: { instanceId: "codex", model: "harness-model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
    });
  // The peer stamps its own creation time, and the home server recognizes an agent by it.
  const created = new Map(
    world.peer
      .query<{ thread_id: string; created_at: string }>(
        "SELECT thread_id, created_at FROM projection_threads",
      )
      .map((row) => [row.thread_id, row.created_at]),
  );
  await world.home.kill("SIGTERM");
  const file = world.home.userdata("remote-agents.json");
  const registry = JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
    agents: Array<Record<string, unknown>>;
  };
  const { assignment: _, firstMessageId: _first, ...model } = registry.agents[0]!;
  registry.agents.push(
    ...ids.map((threadId, index) => ({
      ...model,
      threadId,
      title: `Linked agent ${index}`,
      createdAt: created.get(threadId),
      peerCreatedAt: created.get(threadId),
    })),
  );
  NodeFS.writeFileSync(file, JSON.stringify(registry));
  await world.home.start();
  return ids;
}

async function measureLinkedAgents(root: string, build: string) {
  const probeFile = NodePath.join(root, "linked.ndjson");
  const world = await World.open({
    root: createRunRoot(NodePath.join(root, "linked")),
    homeBuild: build,
    peerBuild: build,
    probeFile,
    agents: { worker: true },
  });
  try {
    const ids = await addLinkedAgents(world);
    // One working agent keeps the home server at its faster polling pace.
    await occupyWorker(world);
    const settled = world.toPeer.polls;
    await until("steady polling", () => world.toPeer.polls >= settled + 3);
    const idleFrom = Date.now();
    const pollsFrom = world.toPeer.polls;
    await sleep(IDLE_MS);
    const idleTo = Date.now();
    const polls = world.toPeer.polls - pollsFrom;

    const turn = await world.userTurn("burst");
    const markers = ids.slice(0, BURST).map((threadId) => ({
      threadId,
      marker: world.marker("burst"),
    }));
    const refused: Array<string> = [];
    const burstFrom = Date.now();
    const queue = [...markers];
    await Promise.all(
      Array.from({ length: BURST_AT_ONCE }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const sent = await callTool(turn, "cp_thread_send", {
            threadId: next.threadId,
            message: `Made-up instruction ${next.marker}`,
          });
          if (!sent.ok) refused.push(sent.error);
        }
      }),
    );
    const sentAt = Date.now();
    const arrived = () =>
      markers.filter(({ marker }) => world.provider.deliveries("peer", marker).length > 0).length;
    await until("the burst to arrive", () => arrived() + refused.length >= BURST, 60_000).catch(
      () => undefined,
    );
    const burstTo = Date.now();
    world.provider.finish(turn);
    await sleep(1500);
    if (refused.length) console.log(`Refused sends: ${[...new Set(refused)].join(" | ")}`);
    return [
      {
        ...summarize(probeFile, `idle, ${LINKED_AGENTS} linked agents`, idleFrom, idleTo),
        note: `${polls} polls`,
      },
      {
        ...summarize(probeFile, `burst of ${BURST} sends`, burstFrom, burstTo),
        note: `${arrived()} arrived, all answered after ${(sentAt - burstFrom) / 1000}s`,
      },
    ];
  } finally {
    await world.close();
  }
}

async function measureStartup(root: string, build: string, size: FixtureSize, cache: string) {
  NodeFS.mkdirSync(cache, { recursive: true });
  const fixture = NodePath.join(cache, `${size}.sqlite`);
  if (!readFixtureManifest(fixture, size, SEED))
    await Effect.runPromise(generateFixture(fixture, size, SEED));
  const folder = createRunRoot(NodePath.join(root, "startup"));
  const provider = new FakeProvider();
  const launcher = await provider.listen(folder);
  const probeFile = NodePath.join(root, "startup.ndjson");
  const server = new SandboxServer({
    root: folder,
    name: "home",
    build,
    codexBinary: launcher("home"),
    probeFile,
  });
  allowGeneratedState(server.home);
  NodeFS.copyFileSync(fixture, server.userdata("state.sqlite"), NodeFS.constants.COPYFILE_FICLONE);
  const rows = [];
  try {
    for (const attempt of ["first start (migrates)", "second start"]) {
      await server.start();
      const settledAt = Date.now() + 15_000;
      await sleep(settledAt - Date.now() + 1500);
      rows.push(
        {
          ...summarize(probeFile, `${attempt} on ${size}`, server.startedAt, server.readyAt),
          note: "until ready",
        },
        {
          ...summarize(probeFile, `after ${attempt}`, server.readyAt, settledAt),
          note: "15 s after ready",
        },
      );
      await server.kill("SIGTERM");
    }
  } finally {
    await server.kill();
    provider.close();
  }
  return rows;
}

/** Runs one part after the other, so they do not disturb each other's numbers. */
export async function measureLoad(root: string, build: string, size: FixtureSize) {
  const cache = NodePath.join(NodeOS.homedir(), ".cache/message-delivery/fixtures");
  return [
    ...(await measureLinkedAgents(root, build)),
    ...(await measureStartup(root, build, size, cache)),
  ];
}
