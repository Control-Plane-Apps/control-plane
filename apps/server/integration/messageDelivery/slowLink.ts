/**
 * The same messages over a slow link, where every request of a home takes a large part of the
 * time it waits for an answer, and to a machine that is really gone. A sender must not be told
 * that a slow machine failed, nor be left waiting for a dead one.
 */
import { occupyWorker, settle, track, type Message, type Shipment } from "./message.ts";
import { callTool, type ToolOutcome, type Turn } from "./provider.ts";
import type { LinkDelay } from "./proxy.ts";
import { results } from "./restarted.ts";
import { sleep, until } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";
import { grade } from "./verdict.ts";
import type { World } from "./world.ts";

export const SPEEDS = {
  /** A far machine: opening a connection takes a round trip, and so does each request on it. */
  "rtt-750ms": { connectMs: 750, requestMs: 750 },
  /** A near but overloaded path: every request takes this long, on an open connection too. */
  "request-1500ms": { connectMs: 0, requestMs: 1500 },
} as const satisfies Record<string, LinkDelay>;
export type Speed = keyof typeof SPEEDS;

/**
 * The first four come from the coordinator: to a worker that is idle, in the middle of a turn
 * or settled, and the first message of a new one. `result` is the worker's answer, which the
 * home collects. The last is from a manager on the linked machine to its own worker there. It
 * crosses the link to the home and back.
 */
export const SLOW_SENDS = [
  "idle",
  "busy",
  "settled",
  "first-start",
  "result",
  "manager-follow-up",
] as const;
export type SlowSend = (typeof SLOW_SENDS)[number];

/**
 * All but `dead-machine` strike when the message itself is on the link. `link-down-60s`: it is
 * lost, and nothing crosses in either direction for a minute. `dead-machine`: the machine at the
 * other end is gone for good just before the send, and its address does not even refuse.
 */
export const SLOW_FAULTS = [
  "no-fault",
  "answer-lost",
  "receiver-killed",
  "sender-killed",
  "link-down-60s",
  "dead-machine",
] as const;
export type SlowFault = (typeof SLOW_FAULTS)[number];

/** An answer that is still on a dead machine can neither arrive nor be known to have failed. */
export const isPossible = (fault: SlowFault, send: SlowSend) =>
  fault !== "dead-machine" || send !== "result";
/**
 * What a pair with an older release runs unless everything is asked for. A slow link already
 * makes a sender miss answers, so the other faults mostly repeat what group 6 finds.
 */
export const isForMixedPairs = (fault: SlowFault, send: SlowSend) =>
  fault === "no-fault" && send !== "manager-follow-up";

/** Longer than a server remembers anything it read about a linked machine on the fast link. */
const FORGET_MS = 65_000;
/** A home that backs off asks again after a minute at most. */
const LEAVES_WITHIN_MS = 180_000;
const DOWN_MS = 60_000;
const STARTER = "Demo starter";

async function settleWorker(world: World) {
  const { home, peer, provider, coordinator, worker } = world;
  const turn = await world.userTurn("settle");
  const settled = await callTool(turn, "cp_agent_settle", { agent: worker });
  if (!settled.ok) throw new Error(`Could not settle the worker: ${settled.error}`);
  provider.finish(turn);
  await until(
    "the worker to be settled on its machine",
    () =>
      peer.query(
        "SELECT 1 FROM projection_threads WHERE thread_id = ? AND settled_at IS NOT NULL",
        worker,
      ).length > 0,
  );
  await until("the coordinator to rest", () => world.idle(home, coordinator));
}

/** Everything up to the send. The agents get ready on a fast link, then `slowDown` runs. */
async function prepareSend(
  world: World,
  send: SlowSend,
  slowDown: () => Promise<void>,
): Promise<Shipment> {
  const { home, peer, provider, coordinator } = world;
  const byManager = send === "manager-follow-up";
  let busy: Turn | undefined;
  if (send === "busy" || send === "result") busy = await occupyWorker(world);
  if (send === "settled") await settleWorker(world);
  if (byManager) await world.addOwnWorker();
  await slowDown();

  if (send === "result") {
    const message = track(world, "result", world.marker("result"));
    return {
      message,
      link: world.toPeer,
      match: (request) =>
        request.path.startsWith(`/api/orchestration/threads/${world.worker}`) &&
        busy!.finished &&
        world.idle(peer, world.worker),
      fire: async () => provider.finish(busy!, `Made-up result ${message.marker}`),
    };
  }
  const turn = await (byManager
    ? world.userTurn("manage", peer, world.manager)
    : world.userTurn("send"));
  const marker = world.marker("instruction");
  const message: Message = {
    ...(byManager
      ? track(world, "own-worker", marker, world.ownWorker)
      : send === "first-start"
        ? track(world, "first-start", marker, STARTER)
        : track(world, send === "busy" ? "queued" : "instruction", marker)),
    from: turn.providerThreadId,
  };
  const text = `Made-up instruction ${marker}`;
  return {
    message,
    link: byManager ? world.toHome : world.toPeer,
    match: (request) => request.method === "POST" && request.body.includes(marker),
    fire: async () => {
      message.tool = await (send === "first-start"
        ? callTool(turn, "cp_agent_create", { title: STARTER, message: text, machine: "peer" })
        : world.instruct(turn, text, message.target));
      provider.finish(turn);
      if (!busy) return;
      await until("the coordinator to rest", () => world.idle(home, coordinator));
      provider.finish(busy);
    },
  };
}

const describe = (tool: ToolOutcome | undefined) => JSON.stringify(tool) ?? "no answer yet";

/** What the outcome of the message alone does not show. */
function findProblems(world: World, { flow, marker, from, sentAt }: Message, deliveries: number) {
  // A new agent that was asked for on the linked machine must not run at home instead.
  if (flow === "first-start")
    return world.provider.deliveries("home", marker).some((turn) => turn.providerThreadId !== from)
      ? ["the agent started on the home server"]
      : [];
  if (flow !== "result") return [];
  // The machine is there and has the answer, so a report that it is missing is not enough.
  const read = results(world, world.worker, sentAt);
  return [
    ...(deliveries === 1 ? [] : [`the real result came ${deliveries} times`]),
    ...(read.length > 1
      ? [`${read.length} results: ${read.map(({ outcome }) => outcome).join(" | ")}`]
      : []),
  ];
}

export async function sendOverSlowLink(
  { world, deadMachineMs, ...options }: Context,
  speed: Speed,
  fault: SlowFault,
  send: SlowSend,
): Promise<Report> {
  const { home, peer, toPeer, toHome } = world;
  const { message, link, match, fire } = await prepareSend(world, send, async () => {
    toPeer.delay = toHome.delay = SPEEDS[speed];
    await sleep(FORGET_MS);
  });
  // The machine at the other end of the link from the one that sends the request.
  const far = link === toPeer ? peer : home;
  // The home asks for a result, but the worker's machine is the one that sends it. A manager's
  // follow-up is for a worker on its own machine, and the home is what receives and passes it on.
  const fromPeer = send === "result" || send === "manager-follow-up";
  const [sender, receiver] = fromPeer ? [peer, home] : [home, peer];

  if (fault === "dead-machine") {
    await link.die();
    await far.kill();
    const before = performance.now() - message.sentAt;
    const sending = fire();
    sending.catch(() => {});
    // Nothing answers any more, so this watches until its deadline, also for a second notice.
    const messages = await settle(world, [message], {
      ...options,
      deadlineMs: Math.max(options.deadlineMs, deadMachineMs + 60_000),
    });
    await sending;
    const { notices, seconds } = messages[0]!;
    const problems = findProblems(world, message, messages[0]!.deliveries);
    if (notices.some(({ meaning }) => meaning === "unconfirmed"))
      problems.push("the sender was left in doubt about a message that never left");
    const took = seconds === null ? 0 : seconds - before / 1000;
    if (took * 1000 > deadMachineMs)
      problems.push(`the failure took ${Math.round(took)}s, more than ${deadMachineMs / 1000}s`);
    return { messages, problems };
  }

  let struck = fault === "no-fault";
  let recovered: Promise<void> = Promise.resolve();
  if (!struck) {
    const down = fault === "link-down-60s";
    const run = async () => {
      if (down) {
        toPeer.refuse = toHome.refuse = () => true;
        recovered = sleep(DOWN_MS).then(() => {
          toPeer.refuse = toHome.refuse = undefined;
        });
      } else if (fault !== "answer-lost") {
        const server = fault === "receiver-killed" ? receiver : sender;
        await server.kill();
        recovered = server.start();
      }
    };
    void link
      .arm({ match, phase: down ? "before" : "during", drop: true, run })
      .then(() => (struck = true));
  }
  const sending = fire();
  sending.catch(() => {});
  await until("the message to reach the link", () => struck, LEAVES_WITHIN_MS).catch(() => {});
  if (!struck) link.disarm();
  await Promise.all([recovered, sending]);
  const messages = await settle(world, [message], options);
  // A refusal before the message left can be right, but then the fault was never tried.
  if (!struck && grade(messages[0]!.outcome) === "pass")
    throw new Error(`The message never reached the link: ${describe(message.tool)}`);
  const { outcome, deliveries } = messages[0]!;
  const problems = findProblems(world, message, deliveries);
  // The link works, so being told that a message failed is not good enough here.
  if (fault === "no-fault" && outcome !== "delivered once")
    problems.push("nothing was broken, so it had to arrive once without a failure notice");
  return { messages, problems };
}
