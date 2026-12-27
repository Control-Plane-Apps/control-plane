// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off preferSchemaOverJson:off - Black-box scenarios against real servers in real time.
/** Every failure scenario. Each runs in its own pair of servers. */
import * as NodeFS from "node:fs";

import {
  FLOWS,
  instruct,
  occupyWorker,
  prepare,
  settle,
  type Flow,
  type Judged,
  type Message,
} from "./message.ts";
import type { Phase } from "./proxy.ts";
import { until, type SandboxServer } from "./sandbox.ts";
import { passes } from "./verdict.ts";
import { asUser, type World } from "./world.ts";

type Version = "build" | "0.0.143" | "0.0.146";

export interface Report {
  readonly messages: ReadonlyArray<Judged>;
  /** Broken promises beyond each message's own outcome, such as order. */
  readonly problems: ReadonlyArray<string>;
}
export interface Context {
  readonly world: World;
  readonly deadlineMs: number;
  readonly oldPeer: boolean;
}
export interface Scenario {
  readonly id: string;
  readonly home: Version;
  readonly peer: Version;
  readonly manager: boolean;
  readonly run: (context: Context) => Promise<Report>;
}

type Side = "sender" | "receiver";
type Fault =
  | { readonly type: "none" }
  | { readonly type: "freeze"; readonly side: Side; readonly ms: number }
  | { readonly type: "drop" }
  | { readonly type: "kill"; readonly side: Side; readonly phase: Phase };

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
        await side(fault.side).kill();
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
  return { messages, problems: [] };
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

/** A message whose own coordinator turn failed sits first, with two good ones behind it. */
async function refusedHead({ world, ...options }: Context, old: boolean): Promise<Report> {
  const busy = await occupyWorker(world);
  const failing = await world.userTurn("failing");
  const sent: Array<Message> = [await instruct(world, failing)];
  world.provider.finish(failing, "", "failed");
  await until("the failed turn to be recorded", () => world.idle(world.home, world.coordinator));
  const next = await world.userTurn("next");
  sent.push(await instruct(world, next), await instruct(world, next));
  world.provider.finish(next);
  await until("the coordinator to rest", () => world.idle(world.home, world.coordinator));
  if (old) {
    await world.home.kill("SIGTERM");
    const file = world.home.userdata("remote-agents.json");
    const days = 3 * 24 * 60 * 60 * 1000;
    NodeFS.writeFileSync(
      file,
      NodeFS.readFileSync(file, "utf8").replaceAll(
        /"queuedAt":"([^"]+)"/g,
        (_, at: string) => `"queuedAt":"${new Date(Date.parse(at) - days).toISOString()}"`,
      ),
    );
    await world.home.start();
  }
  world.provider.finish(busy);
  const messages = await settle(world, sent, options);
  const problems = inOrder(messages);
  if (messages[0]!.deliveries) problems.push("the refused message was delivered");
  for (const message of messages.slice(1))
    if (message.deliveries !== 1) problems.push(`${message.marker} was held up`);
  return { messages, problems };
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
  options: { manager?: boolean; home?: Version; peer?: Version } = {},
): Scenario => ({
  id,
  run,
  home: options.home ?? "build",
  peer: options.peer ?? "build",
  manager: options.manager ?? false,
});

const faulted = (
  group: string,
  fault: Fault,
  label: string,
  versions?: { home?: Version; peer?: Version },
) =>
  FLOWS.map((flow) =>
    scenario(`${group}/${label}/${flow}`, (context) => sendThrough(context, flow, fault), {
      manager: flow === "manager",
      ...versions,
    }),
  );

const FREEZES = [5, 10, 20];
const PHASES = ["before", "during", "after"] as const;
const OLD = ["0.0.143", "0.0.146"] as const;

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
  scenario("7-refused-head/fresh", (context) => refusedHead(context, false)),
  scenario("7-refused-head/old", (context) => refusedHead(context, true)),
  scenario("8-halted-retry/stop", (context) => haltDuringRetry(context, "stop")),
  scenario("8-halted-retry/approval", (context) => haltDuringRetry(context, "approval")),
  scenario("8-halted-retry/hold", (context) => haltDuringRetry(context, "hold")),
];

export const succeeded = (report: Report) =>
  report.problems.length === 0 && report.messages.every((message) => passes(message.outcome));
