import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as NodeSqlite from "node:sqlite";
import { afterEach, expect, it } from "vite-plus/test";
import {
  QUOTE_REPLY_EXCERPT_MAX_CHARS,
  normalizeQuoteReplyText,
  clarificationDestinationMatches,
  quoteReplyText,
  type RemoteAgentRecord,
} from "@t3tools/contracts";
import {
  activeWorkers,
  agentProgress,
  linkedAgentRows,
  type AgentProgressRow,
} from "./agentProgress.ts";
import {
  coordinatorPulse,
  materialRows,
  projectAgents,
  readPlacements,
} from "./coordinatorPulse.ts";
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

it("keeps failures, input counts and turn endings private", () => {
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
    ["progress", "2 of 5 steps done. Next: Step 3"],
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

it("keeps errors and pending input private through reconnect and recap", () => {
  const engine = start();
  const agents = derive(engine, [
    row("a", { session: "error", lastError: "Lost the worktree" }),
    row("b", { pendingInput: 1 }),
  ]);
  expect(agents).toEqual([]);
  for (const event of [{}, { reconnect: true }, { requested: true }])
    expect(engine.sync("c", { agents, ...event }).activity).toEqual([]);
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

it("keeps linked input and failure signals private without context", () => {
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
  expect(agentProgress(rows, new Set(), now)).toEqual([]);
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
    result:
      "• Workstream 1 · 2 of 5 steps done. Next: Step 3.\n• Workstream 2 · 2 of 5 steps done. Next: Step 3.",
  });
  expect(snapshot.items[0]).toMatchObject({
    id: "agent:pulse",
    text: "• Workstream 1 · 2 of 5 steps done. Next: Step 3.\n• Workstream 2 · 2 of 5 steps done. Next: Step 3.",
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
  expect(engine.sync("c", { work }).activity).toEqual([]);
  now += 300_000;
  expect(engine.sync("c", { work }).activity).toEqual([]);
  expect(engine.sync("c", { work }).alertIds).toEqual([]);
});

it("publishes decisions immediately even when failure evidence is private", () => {
  const engine = start();
  const failed = row("b", { session: "error" });
  expect(engine.sync("c", { agents: derive(engine, [failed]), work: [] }).activity).toEqual([]);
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
  expect(engine.sync("c", { work }).activity).toEqual([]);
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
  expect(sync(true, []).activity).toEqual([]);
  now += 1000;
  const failure = row("local", { session: "error" });
  expect(sync(false, [failure]).activity).toEqual([]);
  now += 1000;
  expect(sync(true, [failure]).activity).toEqual([]);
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
  expect(snapshot.items[0]?.text).toBe("• Testing expandable details.");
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
  ).toBeUndefined();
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
  expect(review.items[0]?.text).toBe("• Next: Review PDF layout.");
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
  expect(verified.items[0]?.text).toBe("• PDF delivered.");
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
  expect(update?.item.text).toBe("• 0.0.140 passed verification. Signing the Mac build next.");
});

it("freezes grouped workstream bullets through silent cycles, reload and a later decision", () => {
  let engine = start();
  const stream = (id: string, text: string) => ({
    id,
    statusId: id,
    projectId: "p",
    title: "manager: private job title",
    kind: "in-progress",
    text,
    updatedAt: iso(now),
  });
  const build = stream("build", "Build passed. Sign the package next.");
  const review = stream("review", "Review paused. The owner needs the final PDF.");
  const sync = (items: (typeof build)[], reconnect = false) =>
    engine.sync("c", {
      items: materialRows(items, engine.read("c")?.items ?? []),
      work: [],
      reconnect,
    });
  sync([build, review]);
  now += AGENT_PROGRESS_INTERVAL_MS;
  const published = sync([build, review]);
  const text =
    "• Build passed. Sign the package next.\n• Review paused. The owner needs the final PDF.";
  expect(published.items[0]?.text).toBe(text);
  expect(published.activity.map((event) => event.result)).toEqual([text]);
  expect(published.alertIds).toEqual([]);
  db.close();
  engine = start();
  engine.reconcile("c", published, false);
  for (let i = 0; i < 5; i++) {
    now += AGENT_PROGRESS_INTERVAL_MS;
    const edited = {
      ...build,
      title: "Changed job title",
      text: "Build passed.  Sign the package next",
      updatedAt: iso(now),
    };
    expect(sync([{ ...review, updatedAt: iso(now) }, edited], true)).toEqual(published);
  }
  const question = {
    id: "q",
    statusId: "q",
    projectId: "p",
    version: iso(now),
    openedAt: iso(now),
    question: "Ship?",
    recommendation: "Wait",
  };
  const decision = engine.sync("c", { work: [], decisions: [question] });
  expect(decision.revision).toBe(published.revision + 1);
  expect(decision.decisions).toEqual([question]);
  expect(decision.activity).toEqual(published.activity);
  const ref = {
    messageId: `agent:pulse:${published.revision}:${published.updatedAt}:c`,
    label: "coordinator update " + published.revision,
    text,
  };
  expect(clarificationDestinationMatches(quoteReplyText(ref, "Which PDF?"), "c", decision)).toBe(
    true,
  );
  expect(
    clarificationDestinationMatches(
      quoteReplyText({ ...ref, text: "Changed" }, "Which PDF?"),
      "c",
      decision,
    ),
  ).toBe(false);
});

it("chooses the explicit workstream update over duplicate worker progress", () => {
  const status = {
    id: "build",
    projectId: "p",
    statusId: "build",
    kind: "done",
    text: "Signed build ready",
    updatedAt: iso(now),
  };
  const worker = { ...status, id: "agent:w", kind: "progress", text: "Signing the build" };
  expect(coordinatorPulse("c", 1, iso(now), [worker, status], [])?.item.text).toBe(
    "• Signed build ready.",
  );
});

it("keeps complete bullets within the quote limit and fits later short workstreams", () => {
  const rows = Array.from({ length: 9 }, (_, index) => ({
    id: String(index),
    projectId: "p",
    statusId: String(index),
    kind: "in-progress",
    text:
      index === 8
        ? "Review awaits approval."
        : "Build " + index + " " + "x".repeat(240) + ". Check signatures next.",
    updatedAt: iso(now),
  }));
  const pulse = coordinatorPulse("c", 1, iso(now), rows, []);
  const text = pulse?.item.text ?? "";
  expect(text.length).toBeLessThanOrEqual(QUOTE_REPLY_EXCERPT_MAX_CHARS);
  expect(normalizeQuoteReplyText(text)).toBe(text);
  expect(text.split("\n")).toEqual(rows.filter((_, i) => i !== 7).map((r) => "• " + r.text));
  expect(pulse?.activity.result).toBe(text);
  expect(pulse?.item.pulseSources?.map((s) => s.id)).toEqual(
    rows.filter((_, i) => i !== 7).map((r) => r.id),
  );
});

it("retains distinct board identities when actions match", () => {
  const changes = ["build", "review"].map((statusId) => ({
    id: "row-" + statusId,
    projectId: "p",
    statusId,
    kind: "review",
    text: "Check signatures next.",
    updatedAt: iso(now),
  }));
  const pulse = coordinatorPulse("c", 1, iso(now), changes, [])!;
  expect(pulse.item.text).toBe(
    "• build · Check signatures next.\n• review · Check signatures next.",
  );
  expect(pulse.item.pulseSources).toEqual(changes.map(({ id, statusId }) => ({ id, statusId })));
});
