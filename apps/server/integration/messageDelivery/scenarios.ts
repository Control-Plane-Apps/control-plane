// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off preferSchemaOverJson:off - Black-box scenarios against real servers in real time.
/** Every failure scenario. Each runs in its own pair of servers. */
import * as NodeFS from "node:fs";

import {
  FLOWS,
  instruct,
  occupy,
  occupyWorker,
  prepare,
  settle,
  track,
  type Flow,
  type Judged,
  type Message,
} from "./message.ts";
import { afterAnotherRestart, CUT_OFF, cutOffId, cutOffSend } from "./cutOff.ts";
import { callTool, type Turn } from "./provider.ts";
import type { Phase } from "./proxy.ts";
import { sleep, until, type SandboxServer } from "./sandbox.ts";
import { answerAgain, halfAnswer, refusedInShutdown, slowStart } from "./restarted.ts";
import { goBack } from "./goingBack.ts";
import {
  connectionsFor,
  isForMixedPairs,
  isPossible,
  PEER_THREADS,
  SLOW_FAULTS,
  SLOW_SENDS,
  SPEEDS,
  sendOverSlowLink,
  type Speed,
} from "./slowLink.ts";
import { stopBeforeAnswer, UNANSWERED } from "./unanswered.ts";
import {
  betweenAgents,
  homeOutOfReach,
  startOnFlappingLink,
  twiceInShutdown,
} from "./unreachable.ts";
import { grade, isOldHomeNotice, worst, type Grade, type Outcome } from "./verdict.ts";
import { asUser, type World } from "./world.ts";

/**
 * The older releases a mixed pair uses, by commit: a release can be out before it has a tag.
 * Machines are updated one by one, so each of them can meet the build under test.
 */
export const RELEASES: Readonly<Record<string, string>> = {
  "0.0.146": "925aeb661855a57114e440743cd57d22b62e655e",
  "0.0.149": "8dc858a470d8c50ac78811a1b4bc5564e728d11b",
  "0.0.150": "a8c1d1ae445aa1a926d8f364759705871d1b77b8",
};
const OLD = Object.keys(RELEASES);

/** The build under test, or one of `RELEASES`. */
type Version = string;

export interface Report {
  readonly messages: ReadonlyArray<Judged>;
  /** Broken promises beyond each message's own outcome, such as order. */
  readonly problems: ReadonlyArray<string>;
  /** Gaps the build under test documents that showed up. The scenario is then listed apart. */
  readonly limits?: ReadonlyArray<string>;
  /** Answers the build under test gives on purpose that are no plain pass. Also listed apart. */
  readonly documented?: ReadonlyArray<string>;
  /** The compressed thread list of the linked machine, where its size matters. */
  readonly listBytes?: number;
  /** The first requests after the send, to explain its outcome. */
  readonly requests?: ReadonlyArray<string>;
}
export interface Context {
  readonly world: World;
  readonly deadlineMs: number;
  /** How long a sender may wait to hear that the other machine is gone. */
  readonly deadMachineMs: number;
  readonly oldPeer: boolean;
  /** The checkout of the build under test, to upgrade an older server to. */
  readonly build: string;
  /** The checkout of the scenario's `earlier` release. */
  readonly earlier?: string | undefined;
}
export interface Scenario {
  readonly id: string;
  readonly home: Version;
  readonly peer: Version;
  readonly manager: boolean;
  /** Whether there is a linked worker. By default only without a manager. */
  readonly worker: boolean;
  /** Threads the Project on the linked machine already has. By default none. */
  readonly peerThreads?: number | undefined;
  /** A release that a server goes back to in between. */
  readonly earlier?: Version | undefined;
  /** Whether the agents were created with a named model. */
  readonly namesModel: boolean;
  /** Outcomes the build under test documents as a gap. They are listed apart, not passed. */
  readonly knownLimits: ReadonlyArray<Outcome>;
  /** A home server that stays on a released version throughout sends a message right away itself. */
  readonly oldHomeInstruction: boolean;
  /** Only runs with `--all`. */
  readonly extra: boolean;
  readonly run: (context: Context) => Promise<Report>;
}

type Side = "sender" | "receiver";
type Fault =
  | { readonly type: "none" }
  | { readonly type: "freeze"; readonly side: Side; readonly ms: number }
  | { readonly type: "drop" }
  | {
      readonly type: "kill";
      readonly side: Side;
      readonly phase: Phase;
      /** A normal shutdown instead of a crash. Another restart afterwards must change nothing. */
      readonly normally?: boolean;
    };

async function sendThrough({ world, ...options }: Context, flow: Flow, fault: Fault) {
  const { message, link, match, fire } = await prepare(world, flow);
  const side = (name: Side): SandboxServer => message[name];
  let recovered: Promise<void> = Promise.resolve();
  let struck: Promise<void> = Promise.resolve();
  if (fault.type === "freeze")
    struck = link.arm({
      match,
      phase: "before",
      run: () => void (recovered = side(fault.side).freeze(fault.ms)),
    });
  if (fault.type === "drop") struck = link.arm({ match, phase: "during", drop: true });
  if (fault.type === "kill")
    struck = link.arm({
      match,
      phase: fault.phase,
      drop: fault.phase !== "after",
      run: async () => {
        await side(fault.side).kill(fault.normally ? "SIGTERM" : "SIGKILL");
        recovered = side(fault.side).start();
      },
    });
  const fired = fire();
  let reached = false;
  void struck.then(() => (reached = true));
  await until(`the ${fault.type} fault to strike`, () => reached, 60_000);
  await recovered;
  await fired;
  const messages = await settle(world, [message], options);
  const again = fault.type === "kill" && fault.normally;
  return {
    messages,
    problems: again ? await afterAnotherRestart(world, [message], "SIGTERM") : [],
  };
}

/** The server that holds or runs a waiting message dies before its turn comes. */
async function killWhileWaiting({ world, ...options }: Context, name: "home" | "peer") {
  const { message, fire } = await prepare(world, "queued");
  await world[name].kill();
  await world[name].start();
  await fire();
  return { messages: await settle(world, [message], options), problems: [] };
}

/** The home server dies in the middle of the turn that queued a message. */
async function killDuringQueuingTurn({ world, ...options }: Context) {
  const busy = await occupyWorker(world);
  const message = await instruct(world, await world.userTurn("queue"));
  await world.home.kill();
  await world.home.start();
  world.provider.finish(busy);
  return { messages: await settle(world, [message], options), problems: [] };
}

const inOrder = (messages: ReadonlyArray<Judged>) => {
  const times = messages.flatMap((message) => message.deliveredAt ?? []);
  return times.every((time, index) => index === 0 || time > times[index - 1]!)
    ? []
    : ["delivered out of order"];
};

type Behind = "instructions" | "user" | "instructions-and-user" | "withdrawn-user";
interface RefusedHead {
  /**
   * What waits behind the refused message. With instructions in between, the agent's
   * assignment changes before the user's answer to it comes up, so that answer may be refused.
   */
  readonly behind: Behind;
  /**
   * `fresh`: the agent was busy until just now.
   * `queued-days-ago`: the same, but the messages are three days old. Being busy is no reason to drop them.
   * `idle-too-long`: the agent has been idle behind the blocked message for longer than an
   * instruction stays valid. Older servers block forever, so one of them runs until the upgrade.
   */
  readonly age: "fresh" | "queued-days-ago" | "idle-too-long";
}
/** Just over the 15 minutes after which an instruction behind a blocked one is out of date. */
const OUTDATED_MS = 16 * 60_000;

/** The user answers a question about the agent, and the coordinator passes those words on. */
async function sendUserAnswer(world: World, target: string): Promise<Message> {
  const { home, provider, coordinator } = world;
  const asking = await world.userTurn("ask");
  const status = { id: "demo", title: "Demo choice" };
  const asked = await callTool(asking, "cp_status_set", {
    ...status,
    kind: "decide",
    summary: "A made-up choice",
    question: "Which made-up option?",
    recommendation: "Take the first made-up option.",
    answer: "First",
    blocking: true,
    agents: [target],
  });
  if (!asked.ok) throw new Error(`Could not ask the user: ${asked.error}`);
  provider.finish(asking);
  await until("the coordinator to rest", () => world.idle(home, coordinator));
  const [{ opened } = { opened: "" }] = home.query<{ opened: string }>(
    `SELECT json_extract(s.value,'$.decision.openedAt') AS opened
     FROM projection_projects p, json_each(p.assistant_json,'$.statuses') s
     WHERE json_extract(s.value,'$.id') = ?`,
    status.id,
  );
  const words = (marker: string) => `Made-up answer ${marker}`;
  let sent: Message | undefined;
  const answering = await world.userTurn("user", home, coordinator, (marker) => {
    sent = track(world, "user", marker, target);
    return `Re: ${status.title} [status:${status.id}@${Date.parse(opened)}]\n\n${words(marker)}`;
  });
  // Only this tool passes the words on as the user's own. `cp_thread_send` makes them an instruction.
  sent!.tool = await callTool(answering, "cp_agent_message", {
    to: target,
    message: words(sent!.marker),
  });
  if (!sent!.tool.ok) throw new Error(`The answer was not queued: ${sent!.tool.error}`);
  const queued = world.record(target)?.queuedSends;
  if (!queued?.some((send) => send.decision && String(send.text).includes(sent!.marker)))
    throw new Error("The home server did not take the message as the user's own.");
  provider.finish(answering);
  await until("the coordinator to rest", () => world.idle(home, coordinator));
  return sent!;
}

/** A message whose own coordinator turn failed sits first, with good ones behind it. */
async function refusedHead(context: Context, { behind, age }: RefusedHead): Promise<Report> {
  const { world, build, ...options } = context;
  const { home, provider, coordinator } = world;
  const target = behind === "instructions" ? world.worker : world.manager;
  const rest = () => until("the coordinator to rest", () => world.idle(home, coordinator));
  const busy = await occupy(world, target);
  const failing = await world.userTurn("failing");
  const sent: Array<Message> = [await instruct(world, failing, "queued", target)];
  provider.finish(failing, "", "failed");
  await rest();
  if (behind !== "user") {
    const next = await world.userTurn("next");
    sent.push(await instruct(world, next, "queued", target));
    sent.push(await instruct(world, next, "queued", target));
    provider.finish(next);
    await rest();
  }
  if (behind !== "instructions") sent.push(await sendUserAnswer(world, target));
  if (behind === "withdrawn-user") {
    const closing = await world.userTurn("close");
    const closed = await callTool(closing, "cp_status_set", {
      id: "demo",
      kind: "done",
      summary: "No longer needed",
    });
    if (!closed.ok) throw new Error(`Could not close the question: ${closed.error}`);
    provider.finish(closing);
    await rest();
  }
  if (age === "queued-days-ago") {
    await home.kill("SIGTERM");
    const file = home.userdata("remote-agents.json");
    const days = 3 * 24 * 60 * 60 * 1000;
    NodeFS.writeFileSync(
      file,
      NodeFS.readFileSync(file, "utf8").replaceAll(
        /"queuedAt":"([^"]+)"/g,
        (_, at: string) => `"queuedAt":"${new Date(Date.parse(at) - days).toISOString()}"`,
      ),
    );
    await home.start();
  }
  provider.finish(busy);
  if (age === "idle-too-long") {
    await until("the agent to rest", () => world.idle(world.peer, target));
    await sleep(OUTDATED_MS);
    const early = sent.filter(({ marker }) => provider.deliveries("peer", marker).length);
    if (early.length) throw new Error("The old server did not block, so nothing could get old.");
    await home.upgrade(build);
  }

  const messages = await settle(world, sent, options);
  const problems = inOrder(messages);
  const reports = new Set(
    messages.flatMap(({ notices }) =>
      notices.filter(({ via }) => via === "report").map(({ text }) => text),
    ),
  );
  if (reports.size !== 1) problems.push(`the sender read ${reports.size} reports, not one`);
  messages.forEach(({ marker, deliveries, notices }, index) => {
    const mine = sent[index]!.flow === "user";
    const dropped = index === 0 || (!mine && age === "idle-too-long");
    if (!mine && dropped) {
      if (deliveries) problems.push(`${marker} was delivered although it was refused or outdated`);
      if (!notices.some(({ via }) => via === "report"))
        problems.push(`${marker} is not quoted in the report to its sender`);
    }
    if (mine) {
      if (deliveries && behind === "withdrawn-user")
        problems.push(`${marker} was delivered after its question was closed`);
      if (!deliveries && behind === "user") problems.push(`${marker} was held up`);
      const told = notices.filter(({ via }) => via === "user-message.undelivered");
      if (!deliveries && !told.some(({ text }) => text.includes(marker)))
        problems.push("the user was not told in the chat, with their own words");
      if (told.some(({ text }) => /out of date/.test(text)))
        problems.push("the user's message was dropped for being old");
    } else if (!dropped && deliveries !== 1) problems.push(`${marker} was held up`);
  });
  for (const text of reports)
    if (!/None of these \d+ messages ran|This message did not run/.test(text))
      problems.push("the report does not say that nothing ran");
  return { messages, problems };
}

/** What started the turn in which the manager writes: the user, or a report from that worker. */
type Started = "by-user" | "by-report";

async function managerTurn(world: World, started: Started): Promise<Turn> {
  const { peer, provider, manager, ownWorker } = world;
  const turn = await world.userTurn("manage", peer, manager);
  if (started === "by-user") return turn;
  const task = world.marker("task");
  const report = world.marker("report");
  provider.hold.add(task).add(report);
  const sent = await world.instruct(turn, `Made-up task ${task}`, ownWorker);
  if (!sent.ok) throw new Error(`The manager could not give its worker a task: ${sent.error}`);
  provider.finish(turn);
  const working = await provider.turn("peer", task);
  await world.recorded(peer, ownWorker);
  provider.finish(working, `Made-up report ${report}`);
  const reported = await provider.turn("peer", report);
  await world.recorded(peer, manager);
  return reported;
}

/**
 * A manager on the peer writes to its own idle worker, which existed before the
 * home server was updated: right after the home answers again, and a minute later.
 */
async function managerAfterUpgrade(
  context: Context,
  {
    upgrade,
    started,
    oldManager,
  }: {
    readonly upgrade: boolean;
    readonly started: Started;
    /** The manager's machine runs an older release, which allows one message per report. */
    readonly oldManager: boolean;
  },
): Promise<Report> {
  const { world, build, ...options } = context;
  const { home, peer, provider, manager } = world;
  await world.addOwnWorker();
  const open = await managerTurn(world, started);
  if (upgrade) await home.upgrade(build);
  const answered = performance.now();
  const send = async (turn: Turn) => {
    const pair = [
      await instruct(world, turn, "own-worker", world.ownWorker),
      await instruct(world, turn, "own-worker", world.ownWorker),
    ];
    provider.finish(turn);
    await until("the manager to rest", () => world.idle(peer, manager));
    return pair;
  };
  const sent = await send(open);
  await sleep(Math.max(0, 60_000 - (performance.now() - answered)));
  // The worker's reports on the first two start turns of their own.
  await world.quiet();
  sent.push(...(await send(await managerTurn(world, started))));
  const messages = await settle(world, sent, options);
  const problems = inOrder(messages);
  const limits: Array<string> = [];
  messages.forEach(({ marker, deliveries }, index) => {
    if (deliveries === 1) return;
    const tool = sent[index]!.tool;
    const refusal = tool?.ok === false ? tool.error : "no refusal";
    const documented = oldManager && started === "by-report" && index % 2 === 1;
    (documented && tool?.ok === false ? limits : problems).push(
      `the manager could not reach its own worker with ${marker}: ${refusal}`,
    );
  });
  return { messages, problems, limits };
}

type Halt = "stop" | "approval" | "hold";

/** Two messages are being retried when the worker is stopped, asks for approval or is put on hold. */
async function haltDuringRetry({ world, ...options }: Context, halt: Halt): Promise<Report> {
  const { peer, provider, toPeer, worker } = world;
  const busy = await occupyWorker(world);
  const turn = await world.userTurn("queue");
  const sent = [await instruct(world, turn), await instruct(world, turn)];
  provider.finish(turn);
  await until("the coordinator to rest", () => world.idle(world.home, world.coordinator));
  const dispatches = () =>
    toPeer.seen.filter((request) => request.body.includes(sent[0]!.marker)).length;
  toPeer.refuse = (request) =>
    request.method === "POST" && sent.some(({ marker }) => request.body.includes(marker));
  provider.finish(busy);
  await until("a first failed attempt", () => dispatches() > 0);

  const createdAt = new Date().toISOString();
  let release: () => Promise<void>;
  if (halt === "stop") {
    await asUser(peer, { type: "thread.session.stop", threadId: worker, createdAt });
    // The user starts a stopped agent again by writing to it.
    release = async () => provider.finish(await world.userTurn("restart", peer, worker));
  } else if (halt === "approval") {
    const asking = await world.userTurn("asking", peer, worker);
    provider.askApproval(asking);
    const [approval] = await until("the approval request", () => {
      const rows = peer.query<{ request_id: string }>(
        "SELECT request_id FROM projection_pending_approvals WHERE thread_id = ? AND status = 'pending'",
        worker,
      );
      return rows.length ? rows : undefined;
    });
    release = async () => {
      await asUser(peer, {
        type: "thread.approval.respond",
        threadId: worker,
        requestId: approval!.request_id,
        decision: "accept",
        createdAt: new Date().toISOString(),
      });
      provider.finish(asking);
    };
  } else {
    toPeer.refuse = () => true;
    await until("the outage hold", () => world.record(worker)?.waitId, 120_000);
    release = async () => void (toPeer.refuse = undefined);
  }
  const delivered = () => sent.some(({ marker }) => provider.deliveries("peer", marker).length > 0);
  const problems: Array<string> = [];
  if (halt !== "hold") {
    toPeer.refuse = undefined;
    const polls = toPeer.polls;
    await until("four more polls", () => delivered() || toPeer.polls >= polls + 4, 120_000);
  }
  if (delivered()) problems.push(`delivered in spite of the ${halt}`);
  await release();
  const messages = await settle(world, sent, options);
  return { messages, problems: [...problems, ...inOrder(messages)] };
}

const scenario = (
  id: string,
  run: Scenario["run"],
  options: {
    manager?: boolean;
    worker?: boolean;
    peerThreads?: number;
    earlier?: Version;
    namesModel?: boolean;
    home?: Version;
    peer?: Version;
    knownLimits?: ReadonlyArray<Outcome>;
    oldHomeInstruction?: boolean;
    extra?: boolean;
  } = {},
): Scenario => ({
  id,
  run,
  home: options.home ?? "build",
  peer: options.peer ?? "build",
  manager: options.manager ?? false,
  worker: options.worker ?? !options.manager,
  peerThreads: options.peerThreads,
  earlier: options.earlier,
  namesModel: options.namesModel ?? false,
  knownLimits: options.knownLimits ?? [],
  oldHomeInstruction: options.oldHomeInstruction ?? false,
  extra: options.extra ?? false,
});

/** After a crash, a message that was just being handed over is reported as unknown and not repeated. */
const AFTER_CRASH: ReadonlyArray<Outcome> = ["delivered and reported as unconfirmed"];

const faulted = (
  group: string,
  faultOf: Fault | ((flow: Flow) => Fault),
  label: string,
  versions?: { home?: Version; peer?: Version },
) =>
  FLOWS.map((flow) => {
    const fault = typeof faultOf === "function" ? faultOf(flow) : faultOf;
    return scenario(`${group}/${label}/${flow}`, (context) => sendThrough(context, flow, fault), {
      manager: flow === "manager",
      ...(fault.type === "kill" ? { knownLimits: AFTER_CRASH } : {}),
      ...versions,
      oldHomeInstruction:
        flow === "instruction" && versions?.home !== undefined && versions.home !== "build",
    });
  });

const FREEZES = [5, 10, 20];
const PHASES = ["before", "during", "after"] as const;
const SIGNALS = [
  ["killed", "SIGKILL"],
  ["shut-down", "SIGTERM"],
] as const;
type Pair = readonly [label: string, versions: { home?: Version; peer?: Version }];
/** Each older release on either side of the build under test. */
const MIXED = OLD.flatMap((old): ReadonlyArray<Pair> => [
  [`home-${old}`, { home: old }],
  [`peer-${old}`, { peer: old }],
]);
const PAIRS: ReadonlyArray<Pair> = [["both-build", {}], ...MIXED];

export const SCENARIOS: ReadonlyArray<Scenario> = [
  ...faulted("0-healthy", { type: "none" }, "no-fault"),
  ...FREEZES.flatMap((s) =>
    faulted("1-sender-frozen", { type: "freeze", side: "sender", ms: s * 1000 }, `${s}s`),
  ),
  ...FREEZES.flatMap((s) =>
    faulted("2-receiver-frozen", { type: "freeze", side: "receiver", ms: s * 1000 }, `${s}s`),
  ),
  ...faulted("3-answer-lost", { type: "drop" }, "after-commit"),
  ...PHASES.flatMap((phase) =>
    faulted("4-sender-killed", { type: "kill", side: "sender", phase }, phase),
  ),
  scenario("4-sender-killed/while-waiting/queued", (context) => killWhileWaiting(context, "home")),
  scenario("4-sender-killed/while-waiting-turn-open/queued", killDuringQueuingTurn),
  ...CUT_OFF.map((cut) =>
    scenario(cutOffId(cut), (context) => cutOffSend(context, cut), {
      manager: cut.target === "home",
      knownLimits: AFTER_CRASH,
    }),
  ),
  ...PHASES.flatMap((phase) =>
    faulted(
      "9-home-shut-down",
      (flow) => ({
        type: "kill",
        side: flow === "instruction" || flow === "queued" ? "sender" : "receiver",
        phase,
        normally: true,
      }),
      phase,
    ),
  ),
  ...PHASES.flatMap((phase) =>
    faulted("5-receiver-killed", { type: "kill", side: "receiver", phase }, phase),
  ),
  scenario("5-receiver-killed/while-waiting/queued", (context) =>
    killWhileWaiting(context, "peer"),
  ),
  ...OLD.flatMap((old) =>
    (["peer", "home"] as const).flatMap((side) =>
      (
        [
          [{ type: "none" }, "no-fault"],
          [{ type: "freeze", side: "sender", ms: 20_000 }, "sender-frozen-20s"],
          [{ type: "freeze", side: "receiver", ms: 20_000 }, "receiver-frozen-20s"],
          [{ type: "drop" }, "answer-lost"],
          [{ type: "kill", side: "sender", phase: "during" }, "sender-killed"],
          [{ type: "kill", side: "receiver", phase: "during" }, "receiver-killed"],
        ] as const
      ).flatMap(([fault, label]) =>
        faulted(`6-mixed-versions/${side}-${old}`, fault, label, { [side]: old }),
      ),
    ),
  ),
  ...(["by-user", "by-report"] as const).flatMap((started) => [
    ...OLD.flatMap((old) =>
      [old, "build"].map((peer) =>
        scenario(
          `6-home-upgraded/from-${old}/manager-on-${peer}/${started}`,
          (context) =>
            managerAfterUpgrade(context, { upgrade: true, started, oldManager: peer !== "build" }),
          { manager: true, home: old, peer },
        ),
      ),
    ),
    ...["build", ...OLD].map((version) =>
      scenario(
        `6-home-not-restarted/${version}/${started}`,
        (context) =>
          managerAfterUpgrade(context, {
            upgrade: false,
            started,
            oldManager: version !== "build",
          }),
        { manager: true, home: version, peer: version },
      ),
    ),
  ]),
  ...(["instructions", "user", "instructions-and-user", "withdrawn-user"] as const).flatMap(
    (behind) => [
      ...(["fresh", "queued-days-ago"] as const).map((age) =>
        scenario(
          `7-refused-head/${age}/${behind}`,
          (context) => refusedHead(context, { behind, age }),
          {
            manager: behind !== "instructions",
          },
        ),
      ),
      scenario(
        `7-refused-head/idle-too-long/${behind}`,
        (context) => refusedHead(context, { behind, age: "idle-too-long" }),
        { manager: behind !== "instructions", home: "0.0.146" },
      ),
    ],
  ),
  // A message that ran although its older home reported a failure is what these look for, and a
  // FAIL. The one exception: such a home stores a `cp_agent_message` first, says that it could not
  // reach the machine, and then sends it again under the same ID. Only a crash shows that.
  ...PAIRS.flatMap(([pair, versions]) =>
    SIGNALS.flatMap(([label, signal]) =>
      UNANSWERED.map((send) =>
        scenario(
          `10-stopped-before-answer/${pair}/${label}/${send}`,
          (context) => stopBeforeAnswer(context, send, signal),
          {
            ...versions,
            manager: send.startsWith("manager"),
            oldHomeInstruction:
              versions.home !== undefined && label === "killed" && send === "manager-message",
          },
        ),
      ),
    ),
  ),
  ...PAIRS.flatMap(([pair, versions]) => [
    ...SIGNALS.flatMap(([label, signal]) => [
      ...(["resumed", "refused"] as const).map((continuation) =>
        scenario(
          `11-half-answer/${pair}/${label}/${continuation}`,
          (context) => halfAnswer(context, "linked", signal, continuation),
          versions,
        ),
      ),
      scenario(
        `12-answer-again/${pair}/${label}`,
        (context) => answerAgain(context, signal),
        versions,
      ),
    ]),
    ...(["failed-turn", "killed", "shut-down"] as const).map((before) =>
      scenario(
        `13-slow-start/${pair}/${before}`,
        (context) => slowStart(context, before),
        versions,
      ),
    ),
  ]),
  ...SIGNALS.flatMap(([label, signal]) =>
    (["resumed", "refused"] as const).map((continuation) =>
      scenario(`14-half-answer-at-home/${label}/${continuation}`, (context) =>
        halfAnswer(context, "local", signal, continuation),
      ),
    ),
  ),
  ...(["cp_thread_send", "cp_agent_message"] as const).flatMap((tool) =>
    (["once", "twice"] as const).map((times) =>
      scenario(`15-refused-in-shutdown/${tool}/${times}`, (context) =>
        refusedInShutdown(context, tool, times),
      ),
    ),
  ),
  ...SIGNALS.flatMap(([label, signal]) =>
    (["switched-off", "second-crash"] as const).map((continuation) =>
      scenario(`16-half-answer-ended/${label}/${continuation}`, (context) =>
        halfAnswer(context, "linked", signal, continuation),
      ),
    ),
  ),
  ...PAIRS.flatMap(([pair, versions]) =>
    // Only an older machine forgets a message it has stored.
    (["late", versions.peer ? "forgotten" : "failed"] as const).map((start) =>
      scenario(
        `17-flapping-link/${pair}/${start}`,
        (context) => startOnFlappingLink(context, start),
        versions,
      ),
    ),
  ),
  ...(["cp_thread_send", "cp_agent_message"] as const).flatMap((tool) =>
    (["lost", "answer-lost"] as const).map((fate) =>
      scenario(`18-twice-in-shutdown/${tool}/${fate}`, (context) =>
        twiceInShutdown(context, tool, fate),
      ),
    ),
  ),
  ...(["manager", "worker"] as const).flatMap((sender) =>
    (["asking", "sending"] as const).flatMap((step) =>
      (["once", "twice"] as const).map((times) =>
        scenario(
          `19-home-out-of-reach/${sender}/${step}/${times}`,
          (context) => homeOutOfReach(context, sender, step, times),
          { manager: sender === "manager" },
        ),
      ),
    ),
  ),
  ...[...PAIRS, ...OLD.map((old): Pair => [`both-${old}`, { home: old, peer: old }])].flatMap(
    ([pair, versions]) =>
      (["home-agent", "linked-agent"] as const).map((sender) =>
        scenario(
          `20-between-agents/${pair}/${sender}`,
          (context) => betweenAgents(context, sender),
          versions,
        ),
      ),
  ),
  ...(["home", "linked"] as const).flatMap((side) =>
    [false, true].map((namesModel) =>
      scenario(
        `21-back-to-0.0.150/${side}${namesModel ? "/named-model" : ""}`,
        (context) => goBack(context, side),
        { manager: side === "linked", worker: true, earlier: "0.0.150", namesModel },
      ),
    ),
  ),
  ...[false, true].map((namesModel) =>
    scenario(
      `21-back-to-0.0.150/linked${namesModel ? "/named-model" : ""}/keep-watching`,
      (context) => goBack(context, "linked", { keepWatching: true }),
      { manager: true, worker: true, earlier: "0.0.150", namesModel },
    ),
  ),
  scenario(
    "21-back-to-0.0.150/linked/named-model/coordinator-moved",
    (context) => goBack(context, "linked", { coordinatorMoved: true }),
    { manager: true, worker: true, earlier: "0.0.150", namesModel: true },
  ),
  scenario(
    "21-back-to-0.0.150/linked/named-model/from-same-machine",
    (context) => goBack(context, "linked", { fromSameMachine: true }),
    { manager: true, worker: true, earlier: "0.0.150", namesModel: true },
  ),
  // No known limits here: a slow link is no excuse for a doubtful answer.
  ...PAIRS.flatMap(([pair, versions]) =>
    (Object.keys(SPEEDS) as Array<Speed>).flatMap((speed) =>
      SLOW_FAULTS.flatMap((fault) =>
        SLOW_SENDS.filter((send) => isPossible(fault, send)).flatMap((send) =>
          connectionsFor(fault, send).map((connection) =>
            scenario(
              `22-slow-link/${pair}/${speed}/${fault}/${fault === "no-fault" ? `${connection}/` : ""}${send}`,
              (context) => sendOverSlowLink(context, speed, fault, connection, send),
              {
                ...versions,
                manager: send === "manager-follow-up",
                peerThreads: PEER_THREADS,
                // Both are instructions that the home sends straight away.
                oldHomeInstruction:
                  versions.home !== undefined && (send === "idle" || send === "settled"),
                extra: pair !== "both-build" && !isForMixedPairs(fault, send),
              },
            ),
          ),
        ),
      ),
    ),
  ),
  scenario("8-halted-retry/stop", (context) => haltDuringRetry(context, "stop")),
  scenario("8-halted-retry/approval", (context) => haltDuringRetry(context, "approval")),
  scenario("8-halted-retry/hold", (context) => haltDuringRetry(context, "hold")),
];

export const gradeReport = (
  report: Report,
  { knownLimits, oldHomeInstruction }: Pick<Scenario, "knownLimits" | "oldHomeInstruction">,
): Grade =>
  report.problems.length
    ? "FAIL"
    : worst([
        ...report.messages.map((message) =>
          oldHomeInstruction && isOldHomeNotice(message)
            ? "accepted old-version limit"
            : grade(message.outcome, knownLimits),
        ),
        ...(report.limits?.length ? (["known limit"] as const) : []),
        ...(report.documented?.length ? (["documented behaviour"] as const) : []),
      ]);
