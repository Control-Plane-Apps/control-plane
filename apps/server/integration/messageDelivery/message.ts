// @effect-diagnostics globalDate:off preferSchemaOverJson:off - Reads evidence from real servers in real time.
/** Sends one message along one of the paths under test and collects what became of it. */
import { callTool, type ToolOutcome, type Turn } from "./provider.ts";
import type { LinkProxy, LinkRequest } from "./proxy.ts";
import { sleep, until, type SandboxServer } from "./sandbox.ts";
import {
  judge,
  pairReports,
  readNotice,
  readReport,
  type Notice,
  type Outcome,
} from "./verdict.ts";
import type { World } from "./world.ts";

/**
 * `instruction`: coordinator to an idle linked worker, sent straight away.
 * `queued`: the same to a busy worker, so the home server sends it later.
 * `result`: the worker's answer, which the home server collects.
 * `manager`: a manager placed on the peer messages the coordinator at home.
 */
export const FLOWS = ["instruction", "queued", "result", "manager"] as const;
export type Flow = (typeof FLOWS)[number];

export interface Message {
  readonly marker: string;
  /**
   * `own-worker`: the placed manager to a worker of its own. `user`: the user's own words.
   * `between-agents`: from a worker on one machine to a worker on the other.
   * `first-start`: the first message of a new linked worker.
   */
  readonly flow: Flow | "own-worker" | "user" | "between-agents" | "first-start";
  /** The recipient's thread, or the title of an agent that does not exist yet. */
  readonly target: string;
  readonly sender: SandboxServer;
  readonly receiver: SandboxServer;
  readonly senderThread: string;
  readonly sentAt: number;
  readonly knownActivities: ReadonlySet<string>;
  tool?: ToolOutcome;
  /** The provider thread of the sending agent, whose own turns are no deliveries. */
  from?: string;
  /** The coordinator's reservation, which later notices refer to. */
  claim?: string | undefined;
}

export interface Shipment {
  readonly message: Message;
  readonly link: LinkProxy;
  /** The request that carries this message between the servers. */
  readonly match: (request: LinkRequest) => boolean;
  /** Starts the send. Resolves when the sending agent has its answer, if it waits for one. */
  readonly fire: () => Promise<void>;
}

interface Activity {
  readonly activity_id: string;
  readonly thread_id: string;
  readonly tone: string;
  readonly kind: string;
  readonly summary: string;
  readonly payload_json: string;
}
const activities = (server: SandboxServer, threads: ReadonlyArray<string>) =>
  server.query<Activity>(
    `SELECT activity_id, thread_id, tone, kind, summary, payload_json
     FROM projection_thread_activities
     WHERE thread_id IN (${threads.map(() => "?").join(",")}) AND (kind LIKE 'agent%' OR kind LIKE 'user-message%')
     ORDER BY created_at, activity_id`,
    ...threads,
  );
const claims = (server: SandboxServer, thread: string) =>
  activities(server, [thread]).filter((row) => row.kind === "agent-instruction.claim");

/** Where a notice about a message can show up on the home server. */
const homeThreads = (world: World, flow: Message["flow"]) =>
  flow === "between-agents" ? [world.coordinator, world.localWorker] : [world.coordinator];

export function track(
  world: World,
  flow: Message["flow"],
  marker: string,
  target = world.worker,
): Message {
  const toHome = flow === "result" || flow === "manager";
  const [sender, receiver] = toHome
    ? [world.peer, world.home]
    : [flow === "own-worker" ? world.peer : world.home, world.peer];
  return {
    marker,
    flow,
    target,
    sender,
    receiver,
    senderThread:
      flow === "result"
        ? world.worker
        : flow === "manager" || flow === "own-worker"
          ? world.manager
          : world.coordinator,
    sentAt: performance.now(),
    knownActivities: new Set(
      [
        ...activities(world.home, homeThreads(world, flow)),
        ...activities(world.peer, [world.worker, world.manager]),
      ].map((row) => row.activity_id),
    ),
  };
}

/** Sends an instruction to the worker from an open coordinator turn. */
export async function instruct(
  world: World,
  turn: Turn,
  flow: Message["flow"] = "queued",
  target = world.worker,
): Promise<Message> {
  const message = track(world, flow, world.marker(flow), target);
  message.tool = await world.instruct(turn, `Made-up instruction ${message.marker}`, target);
  return message;
}

/** Gives the worker a turn that stays open. */
export async function occupyWorker(world: World): Promise<Turn> {
  return occupy(world, world.worker);
}

export async function occupy(world: World, threadId: string): Promise<Turn> {
  const marker = world.marker("busy");
  world.provider.hold.add(marker);
  const turn = await world.userTurn("assign");
  const sent = await callTool(turn, "cp_thread_send", { threadId, message: `Keep busy ${marker}` });
  if (!sent.ok) throw new Error(`Could not occupy the agent: ${sent.error}`);
  world.provider.finish(turn);
  const busy = await world.provider.turn("peer", marker);
  await world.recorded(world.peer, threadId);
  await until("the coordinator to rest", () => world.idle(world.home, world.coordinator));
  return busy;
}

/** Everything up to the send itself, so a fault can be armed first. */
export async function prepare(world: World, flow: Flow): Promise<Shipment> {
  const { provider } = world;
  if (flow === "manager") {
    const turn = await occupy(world, world.manager);
    const message = track(world, flow, world.marker(flow));
    return {
      message,
      link: world.toHome,
      match: (request) => request.method === "POST" && request.body.includes(message.marker),
      fire: async () => {
        message.tool = await callTool(turn, "cp_agent_message", {
          to: world.coordinator,
          message: `Made-up report ${message.marker}`,
        });
        provider.finish(turn);
      },
    };
  }
  if (flow === "result") {
    const turn = await occupyWorker(world);
    const message = track(world, flow, world.marker(flow));
    return {
      message,
      link: world.toPeer,
      match: (request) =>
        request.path.startsWith(`/api/orchestration/threads/${world.worker}`) &&
        turn.finished &&
        world.idle(world.peer, world.worker),
      fire: async () => provider.finish(turn, `Made-up result ${message.marker}`),
    };
  }
  const isDispatch = (message: Message) => (request: LinkRequest) =>
    request.method === "POST" && request.body.includes(message.marker);
  if (flow === "queued") {
    const busy = await occupyWorker(world);
    const turn = await world.userTurn("queue");
    const message = await instruct(world, turn);
    if (!message.tool?.ok) throw new Error(`Not queued: ${message.tool?.error}`);
    provider.finish(turn);
    await until("the coordinator to rest", () => world.idle(world.home, world.coordinator));
    return {
      message,
      link: world.toPeer,
      match: isDispatch(message),
      fire: async () => provider.finish(busy),
    };
  }
  const turn = await world.userTurn("send");
  const message = track(world, flow, world.marker(flow));
  return {
    message,
    link: world.toPeer,
    match: isDispatch(message),
    fire: async () => {
      message.tool = await world.instruct(turn, `Made-up instruction ${message.marker}`);
      provider.finish(turn);
    },
  };
}

/** Turns that gave the message to its recipient since it was sent. */
export const arrivals = ({ provider }: World, { marker, receiver, from, sentAt }: Message) =>
  provider
    .deliveries(receiver.name, marker)
    .filter((turn) => turn.providerThreadId !== from && turn.at >= sentAt);

const isFailureReport =
  /^Result from agent .*: (failed|stopped before finishing|result unverified)/m;

/** Only the line that says it. The turn around it has words of its own about other things. */
const lineOf = (text: string, start: string) => text.slice(text.indexOf(start)).split("\n")[0]!;

export function gather(
  world: World,
  message: Message,
  all: ReadonlyArray<Message>,
  oldPeer: boolean,
) {
  const { marker, flow } = message;
  const deliveries = arrivals(world, message).length;
  const notices: Array<Notice> = [];
  const entries: Array<Notice> = [];
  if (message.tool?.ok === false) notices.push(readNotice("tool error", message.tool.error));

  const fresh = [
    ...activities(world.home, homeThreads(world, flow)),
    ...activities(world.peer, [world.worker, world.manager].filter(Boolean)),
  ].filter((row) => !message.knownActivities.has(row.activity_id));
  if (flow === "instruction" || flow === "queued" || flow === "user") {
    const taken = new Set(all.filter((other) => other !== message).map((other) => other.claim));
    message.claim ??= claims(world.home, world.coordinator).find(
      (row) => !message.knownActivities.has(row.activity_id) && !taken.has(row.activity_id),
    )?.activity_id;
  }
  const { claim } = message;
  for (const row of fresh) {
    if (row.tone !== "error") continue;
    const named =
      row.payload_json.includes(marker) ||
      (claim !== undefined && row.payload_json.includes(claim));
    if (!named && all.length > 1) continue;
    const { detail } = JSON.parse(row.payload_json) as { detail?: string };
    entries.push(readNotice(row.kind, `${row.summary}. ${detail ?? ""}`));
  }
  const reports = world.provider.turns.flatMap((turn) =>
    turn.session.server === message.sender.name && turn.at >= message.sentAt
      ? (readReport(turn.text, marker) ?? [])
      : [],
  );
  notices.push(...pairReports(reports, entries));
  // The home server also tells the agent that asked in a message how a request ended.
  const asker = flow === "own-worker" ? "peer" : "home";
  for (const turn of world.provider.turns) {
    if (turn.session.server !== asker || turn.at < message.sentAt || turn.text.includes(marker))
      continue;
    const report = isFailureReport.exec(turn.text)?.[0];
    if (!report || flow === "manager" || flow === "between-agents") continue;
    // This one says itself whether the message was not sent or may have arrived.
    const notStarted = flow !== "result" && turn.text.includes(`${report} to start`);
    const aboutDelivery =
      notStarted || (flow === "result" ? report.includes("unverified") : deliveries === 0);
    if (aboutDelivery && all.length === 1)
      notices.push(readNotice("agent result", notStarted ? lineOf(turn.text, report) : report));
  }

  const record =
    flow === "first-start"
      ? world.records().find(({ title }) => title === message.target)
      : world.record(flow === "manager" ? world.manager : message.target);
  const holds = (value: unknown) => {
    const text = JSON.stringify(value) ?? "";
    return text.includes(marker) || (claim !== undefined && text.includes(claim));
  };
  const pending =
    flow === "result"
      ? record?.inFlight != null
      : flow === "first-start"
        ? record?.state === "pending" || record?.inFlight != null
        : flow !== "manager" && (holds(record?.queuedSends) || holds(record?.inFlight));
  return { deliveries, notices, pending, oldPeer };
}

export interface Judged {
  readonly marker: string;
  readonly outcome: Outcome;
  readonly deliveries: number;
  readonly deliveredAt: number | null;
  readonly notices: ReadonlyArray<Notice>;
  /** From the send to the delivery, or to the first notice that decides the outcome. */
  readonly seconds: number | null;
  readonly blockedBy: string | null;
  /** What the sending tool call answered. */
  readonly answer?: ToolOutcome | undefined;
}

const refusal =
  /queued send to a remote agent was not started[\s\S]{0,400}?detail: (["'`])([\s\S]*?)\1/g;

/**
 * Waits until every message has an outcome that three more complete polls of the
 * peer do not change, or until the deadline. Then judges each. With `unchangedMs`, an outcome
 * that lasted that long is enough too, for links on which polls do not get through.
 */
export async function settle(
  world: World,
  messages: ReadonlyArray<Message>,
  {
    oldPeer = false,
    deadlineMs,
    unchangedMs = Infinity,
    awaited = messages,
  }: {
    oldPeer?: boolean;
    deadlineMs: number;
    unchangedMs?: number;
    /** Ends when these have an outcome. The others only help to tell whose notice is whose. */
    awaited?: ReadonlyArray<Message>;
  },
): Promise<ReadonlyArray<Judged>> {
  const end = performance.now() + deadlineMs;
  const firstSeen = new Map<string, number>();
  let last = "";
  let polls = world.toPeer.polls;
  let changedAt = performance.now();
  let evidence = messages.map((message) => gather(world, message, messages, oldPeer));
  while (performance.now() < end) {
    evidence = messages.map((message) => gather(world, message, messages, oldPeer));
    evidence.forEach((item, index) => {
      const { marker } = messages[index]!;
      if (!firstSeen.has(marker) && !judge(item).startsWith("silent"))
        firstSeen.set(marker, performance.now());
    });
    const state = JSON.stringify(evidence);
    if (state !== last) {
      polls = world.toPeer.polls;
      changedAt = performance.now();
    }
    last = state;
    const decided = evidence.every(
      (item, index) =>
        !awaited.includes(messages[index]!) || (!item.pending && !judge(item).startsWith("silent")),
    );
    if (
      decided &&
      (world.toPeer.polls >= polls + 3 || performance.now() - changedAt >= unchangedMs)
    )
      break;
    await sleep(250);
  }
  const blocked = [...world.home.logText.matchAll(refusal)].at(-1)?.[2] ?? null;
  return evidence.map((item, index) => {
    const message = messages[index]!;
    const outcome = judge(item);
    const delivery = arrivals(world, message)[0];
    const at = delivery?.at ?? firstSeen.get(message.marker);
    return {
      marker: message.marker,
      outcome,
      deliveries: item.deliveries,
      deliveredAt: delivery?.at ?? null,
      notices: item.notices,
      seconds: at === undefined ? null : Math.round((at - message.sentAt) / 100) / 10,
      blockedBy: outcome.startsWith("silent") ? blocked : null,
      answer: message.tool,
    };
  });
}
