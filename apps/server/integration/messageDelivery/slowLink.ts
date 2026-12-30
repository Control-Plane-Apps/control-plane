/**
 * The same messages over a slow link to a machine whose Project has a long thread list, which
 * takes several round trips, and to a machine that is really gone. A sender must not be told
 * that a slow machine failed, nor be left waiting for a dead one.
 */
import { occupyWorker, settle, track, type Message, type Shipment } from "./message.ts";
import { callTool, type ToolOutcome, type Turn } from "./provider.ts";
import type { LinkProxy } from "./proxy.ts";
import { results } from "./restarted.ts";
import { setRoundTrip, type RoundTripMs } from "./roundTrip.ts";
import { sleep, until } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";
import { grade } from "./verdict.ts";
import type { World } from "./world.ts";

export const SPEEDS = {
  "rtt-750ms": 750,
  "rtt-1500ms": 1500,
} as const satisfies Record<string, RoundTripMs>;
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

/**
 * What a message without a fault finds: no connection between the machines, or one that has just
 * been used and is still open. Every fault finds none.
 */
export const CONNECTIONS = ["new-connection", "open-connection"] as const;
export type Connection = (typeof CONNECTIONS)[number];
/** A busy worker's message leaves later, and nobody sends a result, so those always find none. */
export const connectionsFor = (fault: SlowFault, send: SlowSend): ReadonlyArray<Connection> =>
  fault === "no-fault" && send !== "busy" && send !== "result" ? CONNECTIONS : ["new-connection"];

/** About what a Project has after some months of use: a list of almost 900 KB, 55 to 60 KB compressed. */
export const PEER_THREADS = 600;
const LIST_BYTES = { least: 50_000, most: 65_000 };

/** An answer that is still on a dead machine can neither arrive nor be known to have failed. */
export const isPossible = (fault: SlowFault, send: SlowSend) =>
  fault !== "dead-machine" || send !== "result";
/**
 * What a pair with an older release runs unless everything is asked for. A slow link already
 * makes a sender miss answers, so the other faults mostly repeat what group 6 finds.
 */
export const isForMixedPairs = (fault: SlowFault, send: SlowSend) =>
  fault === "no-fault" && send !== "manager-follow-up";

/**
 * Longer than a home keeps a thread list it read on the fast link. Shorter than the minute after
 * which it puts agents on a machine it cannot read on hold, which would be another test.
 */
const FORGET_MS = 10_000;
/** How long after a send its first request may take to leave the server. */
const PROMPT_MS = 500;
/** A home that backs off asks again after a minute at most. */
const LEAVES_WITHIN_MS = 180_000;
const DOWN_MS = 60_000;
/** Twice as long as a home that backs off waits, so a second try would have shown. */
const UNCHANGED_MS = 120_000;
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

/** The connections a send uses stay open after this. Reading an agent is a small request. */
async function openConnections(world: World, turn: Turn, agent: string) {
  const { toPeer, toHome } = world;
  toPeer.keepConnections(true);
  toHome.keepConnections(true);
  const read = await callTool(turn, "cp_agent_read", { agent });
  if (!read.ok) throw new Error(`Could not open the connection: ${read.error}`);
}

/**
 * Everything up to the send. The agents get ready on a fast link, then `slowDown` runs.
 * `connect` runs last, with the turn that sends and an agent it can read.
 */
async function prepareSend(
  world: World,
  send: SlowSend,
  slowDown: () => Promise<void>,
  connect: (turn: Turn, agent: string) => Promise<void>,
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
  await connect(turn, byManager ? world.ownWorker : world.worker);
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

/** Whether the first request of the send found the connection this scenario is about. */
function checkConnection(
  link: LinkProxy,
  connection: Connection,
  firedAt: number,
  roundTripMs: number,
) {
  const after = link.seen.filter(({ at }) => at >= firedAt);
  // On an open connection a request is there after half a round trip, on a new one after 1.5.
  const soon = firedAt + roundTripMs / 2 + PROMPT_MS;
  const found =
    connection === "open-connection"
      ? after.some(({ isFirst, at }) => !isFirst && at < soon)
      : after[0]?.isFirst !== false;
  if (!found) throw new Error(`The send did not use the ${connection.replace("-", " ")}.`);
}

const LISTED_REQUESTS = 40;
/** What crossed both links since the send, as the far end of the slow part saw it. */
function listRequests({ toPeer, toHome }: World, firedAt: number): ReadonlyArray<string> {
  return [
    ...toPeer.seen.map((request) => ({ ...request, to: "peer" })),
    ...toHome.seen.map((request) => ({ ...request, to: "home" })),
  ]
    .filter(({ at }) => at >= firedAt)
    .sort((a, b) => a.at - b.at)
    .slice(0, LISTED_REQUESTS)
    .map(
      ({ to, at, method, path, isFirst, status, bytes }) =>
        `+${((at - firedAt) / 1000).toFixed(1)}s ${method} ${to}${path.split("?")[0]} on ${isFirst ? "a new" : "an open"} connection: ${status ?? "no answer"}, ${bytes} bytes`,
    );
}

export async function sendOverSlowLink(
  { world, deadMachineMs, ...options }: Context,
  speed: Speed,
  fault: SlowFault,
  connection: Connection,
  send: SlowSend,
): Promise<Report> {
  const { home, peer, toPeer, toHome, linkAddress } = world;
  const roundTripMs = SPEEDS[speed];
  const isOpen = connection === "open-connection";
  let listBytes = 0;
  const { message, link, match, fire } = await prepareSend(
    world,
    send,
    async () => {
      listBytes =
        toPeer.seen.findLast(
          ({ path, status }) => status === 200 && path.startsWith("/api/orchestration/shell"),
        )?.bytes ?? 0;
      if (listBytes < LIST_BYTES.least || listBytes > LIST_BYTES.most)
        throw new Error(`The thread list has ${listBytes} bytes, which is not what this tests.`);
      toPeer.keepConnections(false);
      toHome.keepConnections(false);
      // At 1.5 seconds even a small request on a new connection takes too long for some releases,
      // so the connection is opened at the lower speed and then gets slower.
      setRoundTrip(linkAddress, isOpen ? SPEEDS["rtt-750ms"] : roundTripMs);
      await sleep(FORGET_MS);
    },
    async (turn, agent) => {
      if (!isOpen) return;
      await openConnections(world, turn, agent);
      setRoundTrip(linkAddress, roundTripMs);
    },
  );
  // Connections made from here on last as usual, but the send itself finds none.
  toPeer.keepConnections(true);
  toHome.keepConnections(true);
  // The machine at the other end of the link from the one that sends the request.
  const far = link === toPeer ? peer : home;
  // The home asks for a result, but the worker's machine is the one that sends it. A manager's
  // follow-up is for a worker on its own machine, and the home is what receives and passes it on.
  const fromPeer = send === "result" || send === "manager-follow-up";
  const [sender, receiver] = fromPeer ? [peer, home] : [home, peer];

  if (fault === "dead-machine") {
    await link.die(roundTripMs);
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
  const firedAt = performance.now();
  const sending = fire();
  sending.catch(() => {});
  await until("the message to reach the link", () => struck, LEAVES_WITHIN_MS).catch(() => {});
  if (!struck) link.disarm();
  await Promise.all([recovered, sending]);
  const messages = await settle(world, [message], {
    ...options,
    ...(fault === "no-fault" ? { unchangedMs: UNCHANGED_MS } : {}),
  });
  // A refusal before the message left can be right, but then the fault was never tried.
  if (!struck && grade(messages[0]!.outcome) === "pass")
    throw new Error(`The message never reached the link: ${describe(message.tool)}`);
  if (fault === "no-fault" && send !== "busy" && send !== "result")
    checkConnection(link, connection, firedAt, roundTripMs);
  const { outcome, deliveries } = messages[0]!;
  const problems = findProblems(world, message, deliveries);
  // The link works, so being told that a message failed is not good enough here.
  if (fault === "no-fault" && outcome !== "delivered once")
    problems.push("nothing was broken, so it had to arrive once without a failure notice");
  return { messages, problems, listBytes, requests: listRequests(world, firedAt) };
}
