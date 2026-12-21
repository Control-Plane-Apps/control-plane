import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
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
import { coordinatorPulse, projectAgents, readPlacements } from "./coordinatorPulse.ts";
import { AGENT_PROGRESS_INTERVAL_MS, QuietThreadEngine } from "./engine.ts";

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
  const failed = row("d", {
    session: "error",
    turnAt: iso(now - HOUR),
    updatedAt: iso(now - HOUR),
  });
  expect(agentProgress([failed], new Set(["agent:d"]), now)).toEqual([]);
  // Replaying an old plan cannot refresh it.
  const slow = row("e", { plan: plan(1, 3), planAt: iso(now - HOUR) });
  expect(agentProgress([slow], new Set(), now)).toEqual([]);
  expect(agentProgress([slow], new Set(["agent:e"]), now)).toEqual([]);
});

it("lists live rows ahead of failures and omits turn endings", () => {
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
    ["needs-input", "An agent needs input. Review the pending request"],
    ["progress", "2 of 5 steps done. Next: Step 3"],
    ["failed", "Run failed: Provider crashed"],
  ]);
});

it("publishes plan progress only at the two-minute check and never an empty update", () => {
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

it("keeps local and linked turn endings silent for managers and workers, including replay", () => {
  const engine = start();
  const local = ["manager: Model comparison", "PDF delivery"].map((title, i) =>
    row("local-" + i, { title, session: "ready", turnState: "completed", workers: 0 }),
  );
  const remote = linkedAgentRows(
    [
      linked("m", { title: "manager: Report grouping", lastPhase: "completed" }),
      linked("w", { lastPhase: "completed" }),
      linked("idle", { lastPhase: "idle" }),
      linked("settled", { state: "settled", lastPhase: "completed" }),
    ],
    "c",
    new Set(),
  );
  for (const reconnect of [false, true]) {
    const agents = derive(engine, [...local, ...remote]);
    expect(agents).toEqual([]);
    expect(engine.sync("c", { agents, work: [], reconnect }).revision).toBe(0);
    expect(engine.nextDeadline()).toBeNull();
    now += 300_000;
  }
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

it("only maps verified linked input and failure signals without a plan", () => {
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
    ["agent:a", "needs-input", "An agent needs input. Review the pending request"],
    ["agent:b", "needs-input", "An agent needs input. Review the pending request"],
    ["agent:d", "failed", "The run failed. Check the provider error before retrying"],
  ]);
});

it("lists a thread known locally and in the linked store once, from the local row", () => {
  const local = row("a", { session: "ready", turnState: "completed", title: "Local a" });
  const remote = linkedAgentRows([linked("a", { lastPhase: "failed" })], "c", new Set(["a"]));
  expect(remote).toEqual([]);
  expect(agentProgress([local, ...remote], new Set(), now)).toEqual([]);
  // A worker known both ways counts once.
  const counts = activeWorkers(
    [{ threadId: "w", creator: "m" }],
    [linked("w", { creatorThreadId: "m" })],
  );
  expect(counts.get("m")).toBe(1);
});

it("does not treat worker counts as progress", () => {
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
  expect(agentProgress(manager(3), new Set(), now)).toEqual([]);
  expect(agentProgress(manager(0), new Set(), now)).toEqual([]);
  // A linked manager follows the same rule.
  const remote = linkedAgentRows([linked("m", { lastPhase: "completed" })], "c", new Set());
  expect(
    agentProgress(
      remote.map((r) => ({ ...r, workers: 1 })),
      new Set(),
      now,
    ),
  ).toEqual([]);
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

it("coalesces changing objectives in one chronological pulse without replaying on reload", () => {
  let engine = start();
  const batch = (n: number) => {
    const agents = ["build", "review"].map((id) => row(id, { plan: plan(n, 5), planAt: iso(now) }));
    return { agents: derive(engine, agents), work: [] };
  };
  engine.sync("c", batch(1));
  for (let i = 1; i <= 11; i++) {
    now += 10_000;
    expect(engine.sync("c", batch(2)).revision).toBe(0);
  }
  now += 10_000;
  const snapshot = engine.sync("c", batch(2));
  expect(snapshot.activity).toHaveLength(1);
  expect(snapshot.activity[0]).toMatchObject({
    at: iso(now),
    id: "pulse:c:1",
    result: "2 of 5 steps done. Next: Step 3.",
  });
  expect(snapshot.items[0]).toMatchObject({
    id: "agent:pulse",
    text: "2 of 5 steps done. Next: Step 3.",
  });
  db.close();
  engine = start();
  engine.reconcile("c", snapshot, false);
  expect(engine.sync("c", { ...batch(2), reconnect: true }).revision).toBe(1);
  expect(engine.activity("c")).toHaveLength(1);
  now += HOUR;
  expect(engine.sync("c", { agents: [], work: [] }).revision).toBe(1);
  expect(engine.nextDeadline()).toBeNull();
});

it("checks quiet work once despite heartbeats, then resets on a verified change", () => {
  const engine = start();
  const sync = (evidence: string) =>
    engine.sync("c", {
      work: [{ id: "w", title: "Build", projectId: "p", evidence, at: iso(now) }],
    });
  sync("started");
  now += 299_999;
  expect(sync("started").activity).toEqual([]);
  now++;
  expect(engine.due()).toEqual(["c"]);
  expect(sync("started").items).toEqual([]);
  expect(engine.nextDeadline()).toBeNull();
  now += 300_000;
  expect(sync("started").activity).toEqual([]);
  sync("packaging");
  expect(engine.nextDeadline()).toBe(now + 300_000);
  now += 300_000;
  expect(sync("packaging").activity).toEqual([]);
});

it("finds linked children of idle managers and respects holds, project scope and local evidence", () => {
  const manager = linked("m", { lastPhase: "idle" });
  const child = linked("w", { creatorThreadId: "m" });
  const held = linked("held", { creatorThreadId: "m", waitId: "wait" });
  const other = linked("other", { creatorThreadId: "m", homeProjectId: "elsewhere" });
  const local = { ...row("local"), coordinator: "m" };
  const records = [manager, child, held, other, linked("local", { lastPhase: "failed" })];
  const { agents, work } = projectAgents("c", "p", [local], records, activeWorkers([], records));
  expect(agents.map((r) => r.threadId)).toEqual(["local", "w"]);
  expect(work.map((r) => r.id).sort()).toEqual(["held", "local", "w"]);
  const engine = start();
  expect(engine.sync("c", { work }).activity[0]?.result).toContain("is on hold");
  now += 300_000;
  expect(engine.sync("c", { work }).activity).toHaveLength(1);
  expect(engine.sync("c", { work }).alertIds).toEqual([]);
});

it("publishes failures and decisions immediately and ignores empty turn receipts", () => {
  const engine = start();
  const finished = row("a", { session: "ready", turnState: "completed" });
  const changes = { agents: derive(engine, [finished, row("b", { session: "error" })]), work: [] };
  const first = engine.sync("c", changes);
  expect(first.revision).toBe(1);
  expect(first.activity[0]?.result).not.toContain("finished");
  expect(first.items.some((i) => i.kind === "failed")).toBe(true);
  const stale = row("a", { plan: plan(1, 3), planAt: iso(now - 1) });
  engine.sync("c", { agents: derive(engine, [stale, row("b", { session: "error" })]), work: [] });
  expect(engine.nextDeadline()).toBeNull();
  const choice = {
    id: "d",
    projectId: "p",
    statusId: "d",
    version: iso(now),
    openedAt: iso(now),
    question: "Ship?",
    recommendation: "Wait",
  };
  expect(engine.sync("c", { work: [], decisions: [choice] }).decisions).toEqual([choice]);
});

effectIt.effect(
  "bounds stalled registry reads and distinguishes failures from a verified empty list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* readPlacements(Effect.never).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toBeUndefined();
      expect(yield* readPlacements(Effect.fail("offline"))).toBeUndefined();
      expect(yield* readPlacements(Effect.succeed([]))).toEqual([]);
    }),
);

it("checks a quiet linked child on deadline without a local event or a current registry read", () => {
  const engine = start();
  const records = [
    linked("manager", { lastPhase: "idle" }),
    linked("child", { creatorThreadId: "manager" }),
  ];
  const sync = (verified: boolean) => {
    const { agents, work } = projectAgents("c", "p", [], records, new Map(), verified);
    return engine.sync("c", { agents: derive(engine, agents), work });
  };
  sync(true);
  now += 299_999;
  expect(sync(false).activity).toEqual([]);
  now++;
  expect(engine.due()).toEqual(["c"]);
  expect(sync(false).activity).toEqual([]);
  expect(engine.nextDeadline()).toBeNull();
  now += 300_000;
  expect(sync(false).activity).toEqual([]);
  expect(sync(true).activity).toEqual([]);
  expect(engine.nextDeadline()).toBeNull();
});

it("does not report cached claims or a manager finish during a failed read", () => {
  const local = ["manager", "other"].map((id) => ({
    ...row(id, { session: "ready", turnState: "completed" }),
    coordinator: "c",
  }));
  const records = [
    linked("w", { creatorThreadId: "manager" }),
    linked("f", { lastPhase: "failed" }),
    linked("done", { lastPhase: "completed" }),
    linked("ask", { lastPhase: "waiting_for_input" }),
  ];
  const { agents, work } = projectAgents("c", "p", local, records, new Map(), false);
  const engine = start();
  expect(work).toMatchObject([{ id: "w", unverified: true }]);
  const result = engine.sync("c", { agents: derive(engine, agents), work });
  expect(result.items).toEqual([]);
  expect(result.activity).toEqual([]);
});

it("distinguishes placement waits from stalls and skips recovery already reported to this coordinator", () => {
  const records = [
    linked("pending", { state: "pending", lastPhase: "starting" }),
    linked("reported", { waitId: "w", notifiedWaitId: "w", notifiedCoordinatorId: "c" }),
  ];
  const { work } = projectAgents("c", "p", [], records, new Map());
  const engine = start();
  expect(work.map((w) => w.id)).toEqual(["pending"]);
  expect(engine.sync("c", { work }).activity).toEqual([]);
  now += 300_000;
  expect(engine.sync("c", { work }).activity[0]?.result).toContain("Placement is queued");
  expect(engine.nextDeadline()).toBeNull();
});

it("does not repeat an unknown delay if a later read times out and reconnects", () => {
  const engine = start();
  const records = [linked("quiet")];
  const sync = (verified: boolean) => {
    const { work } = projectAgents("c", "p", [], records, new Map(), verified);
    return engine.sync("c", { work });
  };
  sync(true);
  now += 300_000;
  expect(sync(true).activity).toEqual([]);
  expect(sync(false).activity).toEqual([]);
  expect(sync(true).activity).toEqual([]);
});

it("does not replay a linked failure after an unrelated publication during an outage", () => {
  const engine = start();
  const records = [linked("failed", { lastPhase: "failed" })];
  const sync = (verified: boolean, local: AgentProgressRow[]) => {
    const { agents, work } = projectAgents("c", "p", [], records, new Map(), verified);
    return engine.sync("c", { agents: derive(engine, [...agents, ...local]), work });
  };
  expect(sync(true, []).revision).toBe(1);
  now += 1000;
  const failure = row("local", { session: "error" });
  expect(sync(false, [failure]).revision).toBe(2);
  now += 1000;
  expect(sync(true, [failure]).revision).toBe(2);
  expect(engine.nextDeadline()).toBeNull();
});

it("publishes the latest verified project step once and omits raw titles and counts", () => {
  const manager = {
    ...row("m", {
      title: "Manager: Coordinator updates",
      session: "ready",
      turnState: "completed",
    }),
    coordinator: "c",
  };
  const child = {
    ...row("w", {
      planAt: iso(now),
      plan: [{ step: "Testing expandable details", status: "inProgress" }],
    }),
    coordinator: "m",
  };
  const { agents, work } = projectAgents("c", "p", [manager, child], [], new Map([["m", 1]]));
  const engine = start();
  const input = { agents: derive(engine, agents), work };
  const snapshot = engine.sync("c", input);
  expect(snapshot.items[0]?.text).toBe("Testing expandable details.");
  expect(snapshot.activity[0]?.result).toBe(snapshot.items[0]?.text);
  expect(engine.sync("c", { ...input, reconnect: true }).revision).toBe(snapshot.revision);
});

it("omits stale, pending and internal steps from published manager updates", () => {
  const m = {
    ...row("m", { title: "manager: Mobile navigation", session: "ready", turnState: "completed" }),
    workers: 2,
  };
  for (const [step, status, age] of [
    ["Testing toolbar", "inProgress", 300_000],
    ["Testing toolbar", "pending", 0],
    ["cp_thread_send(threadId)", "inProgress", 0],
    ["git worktree list", "inProgress", 0],
    ["Reviewing /home/private", "inProgress", 0],
    ["Testing toolbar", "inProgress", -1],
  ] as const) {
    const child = {
      ...row("w", { planAt: iso(now - age), plan: [{ step, status }] }),
      coordinator: "m",
    };
    const update = coordinatorPulse(
      "c",
      2,
      iso(now),
      agentProgress([child, m], new Set(), now),
      [],
    );
    expect(update?.item.text).not.toBe("Mobile navigation · Awaiting a progress update.");
    expect(update?.item.text ?? "").not.toContain("finished");
    if (status !== "pending") expect(update).toBeUndefined();
  }
});

it("uses verified linked work without promoting completed plan steps or quoting logs", () => {
  const manager = {
    ...row("m", { session: "ready", turnState: "completed", title: "Manager: Web navigation" }),
    coordinator: "c",
  };
  const records = [linked("w", { creatorThreadId: "m", title: "Testing keyboard navigation" })];
  const { agents, work } = projectAgents("c", "p", [manager], records, activeWorkers([], records));
  expect(
    coordinatorPulse("c", 1, iso(now), agentProgress(agents, new Set(), now), work)?.item.text,
  ).toBeUndefined();
  now += 300_000;
  const milestone = {
    ...manager,
    workers: 1,
    planAt: iso(now),
    plan: [{ step: "Keyboard checks", status: "completed" }],
  };
  expect(
    coordinatorPulse("c", 2, iso(now), agentProgress([milestone], new Set(), now), [])?.item.text,
  ).toBeUndefined();
  const failed = {
    ...manager,
    session: "error",
    lastError: "cp_thread_send failed at /private/temp/file",
  };
  expect(
    coordinatorPulse("c", 3, iso(now), agentProgress([failed], new Set(), now), [])?.item.text,
  ).toBe("The run failed. Check the provider error before retrying.");
});

it("shows the recorded review step after a turn, then only the explicit Status outcome", () => {
  const engine = start();
  const report = row("m", {
    title: "manager: Report grouping and PDF delivery",
    session: "ready",
    turnState: "completed",
    workers: 0,
    planAt: iso(now),
    plan: [
      { step: "Preview checks", status: "completed" },
      { step: "Review PDF layout", status: "pending" },
    ],
  });
  const review = engine.sync("c", { agents: derive(engine, [report]), work: [] });
  expect(review.items[0]?.text).toBe("Next: Review PDF layout.");
  now += 300_000;
  expect(derive(engine, [report])).toEqual([]);
  expect(engine.sync("c", { agents: [], work: [], reconnect: true }).revision).toBe(
    review.revision,
  );
  const outcome = {
    id: '["p","pdf"]',
    projectId: "p",
    statusId: "pdf",
    kind: "done",
    title: "Report grouping",
    text: "PDF delivered",
    updatedAt: iso(now),
  };
  const verified = engine.sync("c", { items: [outcome], agents: [], work: [] });
  expect(verified.items[0]?.text).toBe("PDF delivered.");
  expect(
    engine.sync("c", { items: [outcome], agents: [], work: [], reconnect: true }).revision,
  ).toBe(verified.revision);
});

it("drops old generated finishes on restore without replaying or losing a decision", () => {
  const engine = start();
  const old = {
    id: "agent:m",
    projectId: "p",
    statusId: "agent:m",
    kind: "done",
    text: "manager: Model comparison finished",
    updatedAt: iso(now),
  };
  const choice = {
    id: "q",
    projectId: "p",
    statusId: "q",
    question: "Send PDF?",
    recommendation: "Review",
    version: iso(now),
    openedAt: iso(now),
  };
  const revision = { revision: 1, updatedAt: iso(now), items: [old], decisions: [choice] };
  engine.reconcile(
    "c",
    {
      ...revision,
      revision: 2,
      history: [revision],
      readRevision: 0,
      activeCount: 0,
      activity: [],
      alertIds: [],
    },
    false,
  );
  const result = engine.sync("c", { agents: [], decisions: [choice], work: [], reconnect: true });
  expect(result.revision).toBe(2);
  expect(result.decisions).toEqual([choice]);
  expect(result.items).toEqual([]);
  expect(result.history[0]?.items).toEqual([]);
});

it("keeps the verified version and next action without duplicating a title", () => {
  const update = coordinatorPulse(
    "c",
    4,
    iso(now),
    [
      {
        id: "release",
        statusId: "release",
        projectId: "p",
        title: "manager: release 0.0.140",
        text: "0.0.140 passed verification. Signing the Mac build next.",
        kind: "in-progress",
        updatedAt: iso(now),
      },
    ],
    [],
  );
  expect(update?.item.text).toBe("0.0.140 passed verification. Signing the Mac build next.");
});
