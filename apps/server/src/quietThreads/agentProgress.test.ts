import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import { afterEach, expect, it } from "vite-plus/test";
import type { RemoteAgentRecord } from "@t3tools/contracts";
import {
  activeWorkers,
  agentProgress,
  linkedAgentRows,
  type AgentProgressRow,
} from "./agentProgress.ts";
import { AGENT_FINISH_WINDOW_MS, AGENT_PROGRESS_INTERVAL_MS, QuietThreadEngine } from "./engine.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const HOUR = 3_600_000;
let now = HOUR;
let db: NodeSqlite.DatabaseSync;
function start(path = ":memory:") {
  db = new NodeSqlite.DatabaseSync(path);
  return new QuietThreadEngine(db, () => now);
}
afterEach(() => {
  if (db?.isOpen) db.close();
  now = HOUR;
});

const row = (threadId: string, patch: Partial<AgentProgressRow> = {}): AgentProgressRow => ({
  threadId,
  projectId: "p",
  title: "Worker " + threadId,
  session: "running",
  lastError: null,
  pendingInput: 0,
  turnState: "running",
  turnAt: iso(now),
  plan: null,
  planAt: null,
  updatedAt: iso(now),
  ...patch,
});
const plan = (done: number, total: number) =>
  Array.from({ length: total }, (_, i) => ({
    step: "Step " + (i + 1),
    status: i < done ? "completed" : i === done ? "inProgress" : "pending",
  }));
const derive = (engine: QuietThreadEngine, rows: AgentProgressRow[]) =>
  agentProgress(rows, new Set(engine.agents("c").map((i) => i.id)), now);

it("says nothing for a running agent without a plan, and nothing for stale finishes", () => {
  expect(agentProgress([row("a")], new Set(), now)).toEqual([]);
  const old = row("b", { session: "ready", turnState: "completed", turnAt: iso(now - HOUR) });
  expect(agentProgress([old], new Set(), now)).toEqual([]);
  // A stale finish or failure leaves even after it was shown.
  expect(agentProgress([old], new Set(["agent:b"]), now)).toEqual([]);
  const failed = row("d", { session: "error", turnAt: iso(now - HOUR), updatedAt: iso(now - HOUR) });
  expect(agentProgress([failed], new Set(["agent:d"]), now)).toEqual([]);
  // A shown live row stays so its later changes are visible.
  const slow = row("e", { plan: plan(1, 3), planAt: iso(now - HOUR) });
  expect(agentProgress([slow], new Set(), now)).toEqual([]);
  expect(agentProgress([slow], new Set(["agent:e"]), now)).toMatchObject([{ kind: "progress" }]);
});

it("lists live rows ahead of finishes and failures", () => {
  const items = agentProgress(
    [
      row("f", { session: "ready", turnState: "completed" }),
      row("a", { pendingInput: 1, plan: plan(1, 3), planAt: iso(now) }),
      row("b", { session: "error", lastError: "Provider crashed\nstack" }),
      row("c", { plan: plan(2, 5), planAt: iso(now) }),
    ],
    new Set(),
    now,
  );
  expect(items.map((i) => [i.kind, i.text])).toEqual([
    ["needs-input", "Worker a needs input"],
    ["progress", "Worker c: 2 of 5 steps done, 3 left. Next: Step 3"],
    ["done", "Worker f finished"],
    ["failed", "Worker b failed: Provider crashed"],
  ]);
});

it("publishes plan progress only at the five-minute check and never an empty update", () => {
  const engine = start();
  const rows = (done: number) => [row("a", { plan: plan(done, 4), planAt: iso(now) })];
  expect(engine.sync("c", { agents: derive(engine, rows(1)) }).revision).toBe(0);
  const deadline = now + AGENT_PROGRESS_INTERVAL_MS;
  expect(engine.nextDeadline()).toBe(deadline);
  now += 60_000;
  // A later step does not push the check back.
  engine.sync("c", { agents: derive(engine, rows(2)) });
  expect(engine.nextDeadline()).toBe(deadline);
  now = deadline;
  const first = engine.sync("c", { agents: derive(engine, rows(2)) });
  expect(first).toMatchObject({ revision: 1, items: [{ kind: "progress", updatedAt: iso(now) }] });
  expect(first.alertIds).toEqual([]);
  // Unchanged state at the next interval schedules and publishes nothing.
  now += AGENT_PROGRESS_INTERVAL_MS;
  const same = rows(2).map((r) => ({ ...r, planAt: first.items[0]!.updatedAt }));
  expect(engine.sync("c", { agents: derive(engine, same) }).revision).toBe(1);
  expect(engine.nextDeadline()).toBeNull();
});

it("coalesces agents finishing together into one update", () => {
  const engine = start();
  const done = (id: string) => row(id, { session: "ready", turnState: "completed" });
  engine.sync("c", { agents: derive(engine, [done("a")]) });
  const deadline = now + AGENT_FINISH_WINDOW_MS;
  now += 5_000;
  engine.sync("c", { agents: derive(engine, [done("a"), done("b")]) });
  now += 5_000;
  engine.sync("c", { agents: derive(engine, [done("a"), done("b"), done("d")]) });
  expect(engine.nextDeadline()).toBe(deadline);
  now = deadline;
  expect(engine.due()).toEqual(["c"]);
  const state = engine.sync("c", { agents: derive(engine, [done("a"), done("b"), done("d")]) });
  expect(state.revision).toBe(1);
  expect(new Set(state.items.map((i) => i.updatedAt))).toEqual(new Set([iso(deadline)]));
});

it("publishes failures and input requests at once and never replays them", () => {
  const file = ":memory:";
  let engine = start(file);
  const failed = [row("a", { session: "error", lastError: "Lost the worktree" })];
  expect(engine.sync("c", { agents: derive(engine, failed) }).revision).toBe(1);
  // Reconnect, a requested recap and a repeated derivation keep one update.
  expect(engine.sync("c", { agents: derive(engine, failed), reconnect: true }).revision).toBe(1);
  expect(engine.sync("c", { agents: derive(engine, failed), requested: true }).revision).toBe(1);
  const published = engine.read("c")!;
  // A restored sidecar starts from what clients already saw.
  db.close();
  engine = start(file);
  engine.reconcile("c", published, false);
  expect(engine.sync("c", { agents: derive(engine, failed) }).revision).toBe(1);
  const input = [row("a", { pendingInput: 1 })];
  expect(engine.sync("c", { agents: derive(engine, input) })).toMatchObject({
    revision: 2,
    items: [{ kind: "needs-input" }],
  });
});

it("lets a finished agent leave without publishing an empty revision", () => {
  const engine = start();
  const done = [row("a", { session: "error" })];
  expect(engine.sync("c", { agents: derive(engine, done) }).revision).toBe(1);
  now += HOUR;
  expect(engine.sync("c", { agents: [] }).revision).toBe(1);
  expect(engine.nextDeadline()).toBeNull();
});

const linked = (threadId: string, patch: Partial<RemoteAgentRecord> = {}): RemoteAgentRecord => ({
  threadId,
  machineId: "m",
  machineLabel: "Office",
  peerProjectId: "peer",
  homeProjectId: "p",
  title: "Linked " + threadId,
  creatorThreadId: "c",
  runtimeMode: "auto",
  createdAt: iso(now - HOUR),
  state: "open",
  endedAt: null,
  inFlight: null,
  queuedSends: [],
  lastPhase: "running",
  lastActivityAt: iso(now),
  ...patch,
});

it("maps linked agents to input, failure and finish milestones without a plan", () => {
  const rows = linkedAgentRows(
    [
      linked("a", { lastPhase: "waiting_for_input" }),
      linked("b", { lastPhase: "waiting_for_approval" }),
      linked("d", { lastPhase: "failed" }),
      linked("e", { lastPhase: "completed" }),
      // Running without a local plan says nothing.
      linked("f", { lastPhase: "running" }),
      // Another coordinator's agent stays out.
      linked("g", { lastPhase: "completed", creatorThreadId: "other" }),
    ],
    "c",
    new Set(),
  );
  expect(agentProgress(rows, new Set(), now).map((i) => [i.id, i.kind, i.text])).toEqual([
    ["agent:a", "needs-input", "Linked a needs input"],
    ["agent:b", "needs-input", "Linked b needs input"],
    ["agent:d", "failed", "Linked d failed"],
    ["agent:e", "done", "Linked e finished"],
  ]);
});

it("lists a thread known locally and in the linked store once, from the local row", () => {
  const local = row("a", { session: "ready", turnState: "completed", title: "Local a" });
  const remote = linkedAgentRows([linked("a", { lastPhase: "failed" })], "c", new Set(["a"]));
  expect(remote).toEqual([]);
  expect(agentProgress([local, ...remote], new Set(), now)).toMatchObject([
    { id: "agent:a", kind: "done", text: "Local a finished" },
  ]);
  // A worker known both ways counts once.
  const counts = activeWorkers(
    [{ threadId: "w", creator: "m" }],
    [linked("w", { creatorThreadId: "m" })],
  );
  expect(counts.get("m")).toBe(1);
});

it("reports a manager with running workers instead of calling it finished", () => {
  const counts = activeWorkers(
    [{ threadId: "w1", creator: "m" }],
    [
      linked("w2", { creatorThreadId: "m", lastPhase: "waiting_for_input" }),
      linked("w3", { creatorThreadId: "m", state: "pending", lastPhase: "starting" }),
      // Finished, settled or stale workers are not active.
      linked("w4", { creatorThreadId: "m", lastPhase: "completed" }),
      linked("w5", { creatorThreadId: "m", state: "settled", lastPhase: "running" }),
      linked("w6", { creatorThreadId: "m", lastPhase: "stale" }),
    ],
  );
  expect(counts.get("m")).toBe(3);
  const manager = (workers: number) => [
    { ...row("m", { session: "ready", turnState: "completed", title: "Manager" }), workers },
  ];
  expect(agentProgress(manager(3), new Set(), now)).toMatchObject([
    { kind: "reported", text: "Manager reported, 3 workers still running" },
  ]);
  expect(agentProgress(manager(0), new Set(), now)).toMatchObject([
    { kind: "done", text: "Manager finished" },
  ]);
  // A linked manager follows the same rule.
  const remote = linkedAgentRows([linked("m", { lastPhase: "completed" })], "c", new Set());
  expect(
    agentProgress(
      remote.map((r) => ({ ...r, workers: 1 })),
      new Set(),
      now,
    ),
  ).toMatchObject([{ kind: "reported", text: "Linked m reported, 1 worker still running" }]);
});

it("stays silent for stale, unreachable or unknown linked agents", () => {
  const silent = [
    linked("a", { state: "pending", lastPhase: "waiting_for_input" }),
    linked("b", { state: "lost", lastPhase: "failed" }),
    linked("d", { lastPhase: "stale" }),
    linked("e", { lastPhase: "idle" }),
    linked("f", { lastPhase: "failed", unreachableSince: iso(now) }),
    linked("g", { lastPhase: "completed", lastActivityAt: null }),
  ];
  expect(linkedAgentRows(silent, "c", new Set())).toEqual([]);
  // Linked finishes and failures expire like local ones, even once shown.
  const old = linkedAgentRows(
    [
      linked("h", { lastPhase: "completed", lastActivityAt: iso(now - HOUR) }),
      linked("i", { lastPhase: "failed", lastActivityAt: iso(now - HOUR) }),
    ],
    "c",
    new Set(),
  );
  expect(agentProgress(old, new Set(["agent:h", "agent:i"]), now)).toEqual([]);
});
