/**
 * Messages that a link in trouble or a shutdown keeps from arriving, or whose answer it loses:
 * a link that drops every minute while an agent starts, the same words said twice while the
 * server shuts down, and a linked agent that cannot reach its home while its machine shuts down.
 */
import { afterAnotherRestart } from "./cutOff.ts";
import { occupyWorker, settle, track } from "./message.ts";
import { callTool, type ToolOutcome } from "./provider.ts";
import type { LinkProxy, LinkRequest } from "./proxy.ts";
import { assign, judgeResults, polls, results, slowCheckout } from "./restarted.ts";
import { sleep, until, type SandboxServer } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";

const DROP_EVERY_MS = 60_000;
/** Long enough for three misses, after which a home calls the link down. Far below an outage. */
const DROP_FOR_MS = 20_000;
/** Longer than a home waits on a steady link, shorter than a checkout may take. */
const LATE_START_MS = 4 * 60_000;
/** A home gives up after ten minutes. The rest is for the poll that notices and tells it. */
const NOTICE_DUE_MS = 11 * 60_000;

/** Drops a link for a moment every minute until `stop`. */
function flap(link: LinkProxy) {
  const state = { over: false, drops: 0 };
  const wait = async (ms: number) => {
    const end = performance.now() + ms;
    while (!state.over && performance.now() < end) await sleep(100);
  };
  const running = (async () => {
    while (!state.over) {
      const from = link.seen.length;
      link.refuse = () => true;
      await wait(DROP_FOR_MS);
      link.refuse = undefined;
      // Fewer missed requests than that, and the home never saw the link as down.
      if (link.seen.length - from >= 3) state.drops += 1;
      await wait(DROP_EVERY_MS - DROP_FOR_MS);
    }
  })();
  return {
    drops: () => state.drops,
    stop: async () => {
      state.over = true;
      await running;
    },
  };
}

/**
 * `late`: the agent starts after four minutes. `failed`: its provider refuses the message, which
 * its machine records. `forgotten`: an older machine dies while the agent starts and keeps no
 * record of the message, so nothing ever says that it failed.
 */
export type FlappingStart = "late" | "failed" | "forgotten";

/** A linked agent whose last turn failed gets a message, and then its link drops every minute. */
export async function startOnFlappingLink(context: Context, start: FlappingStart): Promise<Report> {
  const { world, ...options } = context;
  const { peer, provider, toPeer, worker } = world;
  provider.finish(await occupyWorker(world), "It broke.", "failed");
  await polls(world);
  await world.quiet();

  const checkout = await slowCheckout(world);
  const since = performance.now();
  const turn = await world.userTurn("send");
  const message = track(world, "instruction", world.marker("instruction"));
  provider.hold.add(message.marker);
  message.tool = await world.instruct(turn, `Made-up instruction ${message.marker}`);
  provider.finish(turn);
  if (!message.tool.ok) throw new Error(`Not sent: ${message.tool.error}`);
  await checkout.begun();
  const link = flap(toPeer);
  try {
    if (start === "late") {
      await sleep(LATE_START_MS);
      const early = results(world, worker, since).map(({ outcome }) => outcome);
      checkout.release();
      const working = await provider.turn("peer", message.marker);
      await world.recorded(peer, worker);
      const marker = world.marker("result");
      provider.finish(working, `Made-up result ${marker}`);
      const report = await judgeResults(context, { agent: worker, since, marker }, "resumed");
      const messages = await settle(world, [message], options);
      if (link.drops() < 3) throw new Error(`The link dropped only ${link.drops()} times.`);
      return {
        messages: [...messages, ...report.messages],
        problems: [
          ...(early.length ? [`reported before it started: ${early}`] : []),
          ...report.problems,
        ],
      };
    }
    if (start === "failed") {
      provider.refuseStarts("peer");
      // Past the second drop, so that the failure falls into a link in trouble.
      await until("two drops", () => link.drops() >= 2, 3 * DROP_EVERY_MS);
      checkout.release();
    } else {
      await peer.kill();
      checkout.release();
      await peer.start();
    }
    const messages = await settle(world, [message], {
      ...options,
      deadlineMs: Math.max(options.deadlineMs, NOTICE_DUE_MS + 60_000),
    });
    const [judged] = messages;
    if (start === "forgotten" && judged!.deliveries)
      throw new Error("The older machine started the agent after all.");
    if (link.drops() < 2) throw new Error(`The link dropped only ${link.drops()} times.`);
    const problems = judged!.deliveries ? ["a message that was refused ran"] : [];
    if (judged!.seconds !== null && judged!.seconds * 1000 > NOTICE_DUE_MS)
      problems.push(`the notice took ${judged!.seconds}s`);
    return { messages, problems };
  } finally {
    await link.stop();
  }
}

/**
 * Stops the server of a sending agent when its request reaches the link, and breaks the
 * request there. `call` runs again just before that if the agent says it `twice`: a server
 * takes no call once it stops. Resolves with what the calls were answered.
 */
async function stopWhileSending(
  { link, server, match }: { link: LinkProxy; server: SandboxServer; match: Match },
  fate: "lost" | "answer-lost",
  times: "once" | "twice",
  call: (leaving?: () => void) => Promise<ToolOutcome>,
): Promise<ReadonlyArray<ToolOutcome>> {
  let gone: Promise<void> | undefined;
  let second: Promise<ToolOutcome> | undefined;
  const struck = link.arm({
    match,
    phase: fate === "lost" ? "before" : "during",
    drop: true,
    run: async () => {
      // A server that tries again before it is gone finds the link still down.
      if (fate === "lost") link.refuse = () => true;
      const stop = () => void (gone ??= server.kill("SIGTERM"));
      if (times === "twice") second = call(() => void sleep(2).then(stop));
      else stop();
      await until("the server to stop", () => gone !== undefined);
      await sleep(300);
    },
  });
  let reached = false;
  void struck.then(() => (reached = true));
  const first = call();
  await until("the message to reach the link", () => reached);
  const answers = [await first, ...(second ? [await second] : [])];
  await gone;
  link.refuse = undefined;
  return answers;
}
type Match = (request: LinkRequest) => boolean;

/**
 * The coordinator says the same words twice in one turn while its server shuts down. The first
 * request never arrives, or it does and its answer is lost. Together they are one message.
 */
export async function twiceInShutdown(
  { world, ...options }: Context,
  tool: "cp_thread_send" | "cp_agent_message",
  fate: "lost" | "answer-lost",
): Promise<Report> {
  const { home, toPeer, worker } = world;
  const turn = await world.userTurn("send");
  const message = track(world, "instruction", world.marker("instruction"));
  const answers = await stopWhileSending(
    {
      link: toPeer,
      server: home,
      match: (request) => request.method === "POST" && request.body.includes(message.marker),
    },
    fate,
    "twice",
    (leaving) =>
      callTool(
        turn,
        tool,
        {
          [tool === "cp_thread_send" ? "threadId" : "to"]: worker,
          message: `Made-up instruction ${message.marker}`,
        },
        leaving,
      ),
  );
  await home.start();
  // Nobody read what the calls answered, so only what comes after the restart is a notice.
  const messages = await settle(world, [message], options);
  const problems =
    fate === "answer-lost" && messages[0]!.deliveries !== 1
      ? ["a message that had arrived was not delivered once"]
      : [];
  problems.push(...(await afterAnotherRestart(world, [message], "SIGTERM")));
  return { messages: messages.map((item) => ({ ...item, answer: answers.at(-1) })), problems };
}

/**
 * A manager or worker on the linked machine writes to its coordinator, and the home cannot be
 * reached while the linked machine shuts down. `asking`: it fails when the home is asked who the
 * recipient is, before the message itself has left. `sending`: the message is lost on its way.
 */
export async function homeOutOfReach(
  { world, ...options }: Context,
  sender: "manager" | "worker",
  step: "asking" | "sending",
  times: "once" | "twice",
): Promise<Report> {
  const { peer, toHome, coordinator } = world;
  const agent = sender === "manager" ? world.manager : world.worker;
  const turn = await world.userTurn("send", peer, agent);
  const message = {
    ...track(world, "manager", world.marker("report")),
    from: turn.providerThreadId,
  };
  const answers = await stopWhileSending(
    {
      link: toHome,
      server: peer,
      match: ({ method, body }) =>
        method === "POST" &&
        (step === "sending"
          ? body.includes(message.marker)
          : /"action":\s*"list"/.test(body) && body.includes(agent)),
    },
    "lost",
    times,
    (leaving) =>
      callTool(
        turn,
        sender === "manager" ? "cp_agent_message" : "cp_thread_send",
        {
          [sender === "manager" ? "to" : "threadId"]: coordinator,
          message: `Made-up report ${message.marker}`,
        },
        leaving,
      ),
  );
  if (answers.some(({ ok }) => ok))
    throw new Error(`A call succeeded without its home: ${JSON.stringify(answers)}`);
  await peer.start();
  const messages = await settle(world, [message], options);
  const [judged] = messages;
  const problems: Array<string> = [];
  if (step === "asking") {
    if (judged!.deliveries) problems.push("a message that never left was delivered");
    else if (!judged!.notices.some(({ text }) => /it did not arrive/.test(text)))
      problems.push("the sender was not told that it did not arrive");
  }
  problems.push(...(await afterAnotherRestart(world, [message], "SIGTERM", peer)));
  return { messages: messages.map((item) => ({ ...item, answer: answers.at(-1) })), problems };
}

/**
 * A worker writes to a worker on the other machine. The message arrives and its answer is lost.
 * `home-agent`: the sender runs beside the coordinator, so the home sends it. `linked-agent`:
 * the sender runs on the linked machine, so the home receives it.
 */
export async function betweenAgents(
  { world, ...options }: Context,
  sender: "home-agent" | "linked-agent",
): Promise<Report> {
  const { home, peer, provider, toPeer, toHome } = world;
  await world.addLocalWorker();
  const fromHome = sender === "home-agent";
  const [server, from, to] = fromHome
    ? [home, world.localWorker, world.worker]
    : [peer, world.worker, world.localWorker];
  const turn = await assign(world, server, from);
  const message = {
    ...track(world, "between-agents", world.marker("note"), to),
    sender: server,
    receiver: fromHome ? peer : home,
    senderThread: from,
    from: turn.providerThreadId,
  };
  let reached = false;
  void (fromHome ? toPeer : toHome)
    .arm({
      match: (request) => request.method === "POST" && request.body.includes(message.marker),
      phase: "during",
      drop: true,
    })
    .then(() => (reached = true));
  const sent = callTool(turn, "cp_agent_message", {
    to,
    message: `Made-up note ${message.marker}`,
  });
  await until("the message to cross the link", () => reached);
  const tool = await sent;
  provider.finish(turn);
  return { messages: await settle(world, [{ ...message, tool }], options), problems: [] };
}
