// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Slows down git in a sandbox and reads real servers.
/**
 * What a sender is told about work that a restart, a shutdown or a slow start got in the way of.
 * The agent that asked must read exactly one result, and it has to be the real one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAnotherRestart } from "./cutOff.ts";
import { occupyWorker, settle, track, type Judged } from "./message.ts";
import { callTool, type Stalled, type Turn } from "./provider.ts";
import { sleep, until, type SandboxServer } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";
import { asUser, rpc, type World } from "./world.ts";

type Signal = "SIGKILL" | "SIGTERM";
/**
 * Whether the interrupted turn goes on after the restart, or its provider refuses to.
 * `switched-off`: the user turned going on after a restart off. `second-crash`: the server
 * dies again while it resumes the turn, and must not try that a second time.
 */
export type Continuation = "resumed" | "refused" | "switched-off" | "second-crash";

interface Result {
  /** `finished`, `failed: …` and so on, as the coordinator reads it. */
  readonly outcome: string;
  readonly body: string;
  readonly at: number;
}
const RESULT = /^Result from agent .*?\(threadId ([^)]+)\): (.*)$/gm;

/** Every result about this agent that the coordinator was given since a moment. */
export function results(world: World, agent: string, since: number): Array<Result> {
  return world.provider.turns
    .filter((turn) => turn.session.server === "home" && turn.at >= since)
    .flatMap((turn) => {
      const heads = [...turn.text.matchAll(RESULT)];
      return heads.flatMap((head, index) =>
        head[1] === agent
          ? {
              outcome: head[2]!,
              body: turn.text.slice(head.index, heads[index + 1]?.index),
              at: turn.at,
            }
          : [],
      );
    });
}

/** Waits for a result and for three more polls without another one, then judges what came. */
export async function judgeResults(
  { world, deadlineMs }: Context,
  { agent, since, marker }: { agent: string; since: number; marker: string },
  expected: Continuation,
): Promise<Report> {
  const read = () => results(world, agent, since);
  const end = performance.now() + deadlineMs;
  let count = -1;
  let polls = 0;
  while (performance.now() < end) {
    if (read().length !== count) {
      count = read().length;
      polls = world.toPeer.polls;
    }
    if (count > 0 && world.toPeer.polls >= polls + 3 && world.idle(world.home, world.coordinator))
      break;
    await sleep(250);
  }
  const all = read();
  const said = all.map(({ outcome }) => outcome).join(" | ");
  const problems: Array<string> = [];
  if (expected === "resumed") {
    if (all.length && !all.some(({ body }) => body.includes(marker)))
      problems.push(`the real result never came, only: ${said}`);
    else if (all.some(({ body }) => !body.includes(marker)))
      problems.push(`a result without the real answer: ${said}`);
    if (all.some(({ outcome }) => !outcome.startsWith("finished")))
      problems.push(`a finished agent was reported as: ${said}`);
  } else if (all.some(({ outcome }) => outcome.startsWith("finished")))
    problems.push("an answer that was cut off was reported as finished");
  else if (all.some(({ outcome }) => !/restart|cut (it )?off|stopped again/i.test(outcome)))
    problems.push(`the result does not say that a restart cut it off: ${said}`);
  const first = all[0]?.at ?? null;
  const judged: Judged = {
    marker,
    outcome:
      all.length === 1 ? "delivered once" : all.length ? "duplicate delivery" : "silent, lost",
    deliveries: all.length,
    deliveredAt: first,
    notices: [],
    seconds: first === null ? null : Math.round((first - since) / 100) / 10,
    blockedBy: null,
  };
  return { messages: [judged], problems };
}

/** Gives an agent a turn that stays open, from a coordinator that rests afterwards. */
export async function assign(world: World, server: SandboxServer, agent: string): Promise<Turn> {
  if (server === world.peer) return occupyWorker(world);
  const marker = world.marker("busy");
  world.provider.hold.add(marker);
  const turn = await world.userTurn("assign");
  const sent = await world.instruct(turn, `Keep busy ${marker}`, agent);
  if (!sent.ok) throw new Error(`Could not occupy the agent: ${sent.error}`);
  world.provider.finish(turn);
  const busy = await world.provider.turn(server.name, marker);
  await world.recorded(server, agent);
  await until("the coordinator to rest", () => world.idle(world.home, world.coordinator));
  return busy;
}

/** The agent writes half of its answer, and its server has it. */
async function sayHalf(world: World, server: SandboxServer, turn: Turn) {
  const half = world.marker("half");
  world.provider.say(turn, `Let me look. ${half}`);
  await until(
    "the half answer to be stored",
    () =>
      server.query("SELECT 1 FROM projection_thread_messages WHERE instr(text, ?) > 0", half)
        .length > 0,
  );
}

/** Starts the server again and holds it at the point where the interrupted turn is to go on. */
async function startStalled(world: World, server: SandboxServer, turn: Turn): Promise<Stalled> {
  const { provider } = world;
  const from = provider.stalled.length;
  await server.start();
  return until(
    "the server to continue the interrupted turn",
    () =>
      provider.stalled.slice(from).find((item) => item.providerThreadId === turn.providerThreadId),
    120_000,
  );
}

export const polls = async (world: World, count = 3) => {
  const from = world.toPeer.polls;
  await until(`${count} polls`, () => world.toPeer.polls >= from + count, 120_000);
};

async function goOn(world: World, server: SandboxServer, agent: string, stalled: Stalled) {
  const from = world.provider.turns.length;
  stalled.release();
  const turn = await until("the continued turn", () =>
    world.provider.turns
      .slice(from)
      .find((item) => !item.text && item.providerThreadId === stalled.providerThreadId),
  );
  await world.recorded(server, agent);
  return turn;
}

/** An agent has written half of its answer when its server goes away. */
export async function halfAnswer(
  context: Context,
  where: "linked" | "local",
  signal: Signal,
  continuation: Continuation,
): Promise<Report> {
  const { world } = context;
  const { provider } = world;
  if (where === "local") await world.addLocalWorker();
  const [server, agent] =
    where === "local" ? [world.home, world.localWorker] : [world.peer, world.worker];
  const turn = await assign(world, server, agent);
  await sayHalf(world, server, turn);
  provider.stallContinued = provider.holdContinued = turn.providerThreadId;
  if (continuation === "switched-off")
    await rpc(server, (client) =>
      client["server.updateSettings"]({ patch: { continueThreadsAfterServerUpdate: false } }),
    );
  const since = performance.now();
  await server.kill(signal);
  if (continuation === "switched-off" || continuation === "second-crash") {
    if (continuation === "second-crash") {
      await startStalled(world, server, turn);
      await server.kill(signal);
    }
    await server.start();
    return judgeResults(context, { agent, since, marker: "[[no answer]]" }, continuation);
  }
  const stalled = await startStalled(world, server, turn);
  await polls(world);
  const early = results(world, agent, since).length;
  const marker = world.marker("result");
  if (continuation === "refused") stalled.refuse();
  else provider.finish(await goOn(world, server, agent, stalled), `Made-up result ${marker}`);
  const report = await judgeResults(context, { agent, since, marker }, continuation);
  return early
    ? { ...report, problems: ["a result came before the turn went on", ...report.problems] }
    : report;
}

/**
 * From now on an agent, the linked worker unless told otherwise, lives in a worktree that is
 * missing, and checking it out takes until `release`. A message to the agent is stored at once
 * but cannot reach it before that.
 */
export async function slowCheckout(world: World, server = world.peer, agent = world.worker) {
  const repository = NodePath.join(server.home, "work", "demo");
  const hold = NodePath.join(server.home, "git-hold");
  const begun = NodePath.join(server.home, "git-begun");
  NodeFS.writeFileSync(hold, "");
  NodeFS.writeFileSync(
    NodePath.join(repository, ".git", "hooks", "post-checkout"),
    `#!/bin/sh\n: > '${begun}'\nwhile [ -e '${hold}' ]; do sleep 0.2; done\n`,
    { mode: 0o755 },
  );
  NodeChildProcess.execFileSync("git", ["-C", repository, "branch", "demo-work"], {
    env: { PATH: "/usr/bin:/bin", HOME: repository, GIT_CONFIG_NOSYSTEM: "1" },
  });
  await asUser(server, {
    type: "thread.meta.update",
    threadId: agent,
    branch: "demo-work",
    worktreePath: NodePath.join(server.home, "work", "demo-work"),
  });
  return {
    begun: () => until("the checkout", () => NodeFS.existsSync(begun), 60_000),
    release: () => NodeFS.rmSync(hold),
  };
}

/**
 * A linked worker asked the coordinator something. The reply to the answer is lost, so the home
 * server sends the same answer again. The worker's machine has it but goes away before the worker
 * does. After the restart the answer waits behind the interrupted turn, and has not run.
 */
export async function answerAgain(context: Context, signal: Signal): Promise<Report> {
  const { world, ...options } = context;
  const { home, peer, provider, toPeer, worker, coordinator } = world;
  const turn = await occupyWorker(world);
  const question = world.marker("question");
  provider.hold.add(question);
  const asked = await callTool(turn, "cp_agent_message", {
    to: coordinator,
    message: `Which made-up option? ${question}`,
  });
  if (!asked.ok) throw new Error(`The worker could not ask: ${asked.error}`);
  const asking = await provider.turn("home", question);
  await world.recorded(home, coordinator);
  await sayHalf(world, peer, turn);
  const checkout = await slowCheckout(world);

  const answer = track(world, "instruction", world.marker("answer"));
  const match = (request: { method: string; body: string }) =>
    request.method === "POST" && request.body.includes(answer.marker);
  const struck = toPeer.arm({ match, phase: "during", drop: true });
  const since = performance.now();
  answer.tool = await callTool(asking, "cp_agent_message", {
    to: worker,
    message: `Made-up answer ${answer.marker}`,
  });
  await struck;
  await checkout.begun();
  if (toPeer.seen.filter(match).length < 2)
    throw new Error(`The answer was not sent again: ${JSON.stringify(answer.tool)}`);
  if (provider.deliveries("peer", answer.marker).length)
    throw new Error("The answer reached the worker before its machine went away.");
  provider.stallContinued = provider.holdContinued = turn.providerThreadId;
  provider.hold.add(answer.marker);
  await peer.kill(signal);
  checkout.release();
  provider.finish(asking);
  const stalled = await startStalled(world, peer, turn);
  await polls(world, 4);
  const problems = results(world, worker, since).length
    ? ["a result came before the turn went on and the answer ran"]
    : [];
  const marker = world.marker("result");
  const text = `Made-up result ${marker}`;
  const continued = await goOn(world, peer, worker, stalled);
  await polls(world);
  provider.finish(continued, text);
  // The answer gets a turn of its own, unless it joined the one that went on.
  const finishRest = () => {
    for (const item of provider.turns)
      if (!item.finished && item.session.server === "peer" && item.at > since)
        provider.finish(item, text);
  };
  const state = { over: false };
  const finishing = (async () => {
    while (!state.over) {
      finishRest();
      await sleep(500);
    }
  })();
  try {
    const report = await judgeResults(context, { agent: worker, since, marker }, "resumed");
    const [judged] = await settle(world, [answer], options);
    await polls(world);
    const total = results(world, worker, since).length;
    if (total !== report.messages[0]!.deliveries) problems.push(`${total} results in the end`);
    return {
      messages: [...report.messages, judged!],
      problems: [...problems, ...report.problems],
    };
  } finally {
    state.over = true;
    await finishing;
  }
}

/** Longer than a home server lets a stopped session take to start. */
const SLOW_START_MS = 25_000;

/**
 * A linked worker whose last turn failed gets a message, and its machine first has to check out
 * a large worktree again. Until then its session still reads as failed. That turn failed by
 * itself, or because a restart cut it off and it could not go on.
 */
export async function slowStart(
  context: Context,
  before: "failed-turn" | "killed" | "shut-down",
): Promise<Report> {
  const { world } = context;
  const { peer, provider, worker } = world;
  const failing = await occupyWorker(world);
  if (before === "failed-turn") provider.finish(failing, "It broke.", "failed");
  else {
    provider.stallContinued = failing.providerThreadId;
    await peer.kill(before === "killed" ? "SIGKILL" : "SIGTERM");
    const stalled = await startStalled(world, peer, failing);
    provider.stallContinued = "";
    stalled.refuse();
    // It never ends by itself, because its server is gone.
    failing.finished = true;
  }
  await polls(world);
  await world.quiet();

  const checkout = await slowCheckout(world);
  const since = performance.now();
  const turn = await world.userTurn("send");
  const task = world.marker("instruction");
  provider.hold.add(task);
  const sent = await world.instruct(turn, `Made-up instruction ${task}`);
  provider.finish(turn);
  if (!sent.ok) throw new Error(`Not sent: ${sent.error}`);
  await checkout.begun();
  await sleep(SLOW_START_MS);
  await polls(world);
  const early = results(world, worker, since).map(({ outcome }) => outcome);
  checkout.release();
  const working = await provider.turn("peer", task);
  await world.recorded(peer, worker);
  const marker = world.marker("result");
  provider.finish(working, `Made-up result ${marker}`);
  const report = await judgeResults(context, { agent: worker, since, marker }, "resumed");
  return early.length
    ? { ...report, problems: [`reported before it started: ${early}`, ...report.problems] }
    : report;
}

/**
 * The linked machine refuses a message while the sender's server shuts down. The turn that
 * would read that answer ends with the server, so the sender has to be told after the restart.
 * `twice`: the agent says the same words again before its server is gone.
 */
export async function refusedInShutdown(
  { world, ...options }: Context,
  tool: "cp_thread_send" | "cp_agent_message",
  times: "once" | "twice",
): Promise<Report> {
  const { home, toPeer, worker } = world;
  const turn = await world.userTurn("send");
  const message = track(world, "instruction", world.marker("instruction"));
  const call = (leaving?: () => void) =>
    callTool(
      turn,
      tool,
      {
        [tool === "cp_thread_send" ? "threadId" : "to"]: worker,
        message: `Made-up instruction ${message.marker}`,
      },
      leaving,
    );
  let gone: Promise<void> | undefined;
  let second: ReturnType<typeof call> | undefined;
  const struck = toPeer.arm({
    match: (request) => request.method === "POST" && request.body.includes(message.marker),
    phase: "before",
    run: async () => {
      const stop = () => void (gone ??= home.kill("SIGTERM"));
      // The server takes no call once it stops, so the second one leaves just before.
      if (times === "twice") second = call(() => void sleep(2).then(stop));
      else stop();
      await until("the server to stop", () => gone !== undefined);
      await sleep(300);
    },
    answer: ({ body }) => {
      const { commandId, threadId } = JSON.parse(body) as { commandId: string; threadId: string };
      const detail = "A made-up refusal.";
      const refusal = { _tag: "EnvironmentTurnRefusedError", commandId, threadId, detail };
      return { status: 409, body: JSON.stringify(refusal) };
    },
  });
  const first = await call();
  await struck;
  const answers = [first, ...(second ? [await second] : [])];
  await gone;
  if (answers.some(({ ok }) => ok))
    throw new Error(`A call succeeded in spite of the refusal: ${JSON.stringify(answers)}`);
  await home.start();
  // Nobody read what the calls answered, so only what comes after the restart is a notice.
  const messages = await settle(world, [message], options);
  const problems = messages[0]!.deliveries ? ["a refused message was delivered"] : [];
  problems.push(...(await afterAnotherRestart(world, [message], "SIGTERM")));
  return { messages: messages.map((item) => ({ ...item, answer: answers.at(-1) })), problems };
}
