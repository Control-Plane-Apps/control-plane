/**
 * The user installs the build under test, goes back to the release before it, and installs the
 * build again, all on the same data. The older release does not know the build's own records.
 */
import { afterAnotherRestart } from "./cutOff.ts";
import {
  gather,
  instruct,
  occupyWorker,
  settle,
  track,
  type Judged,
  type Message,
} from "./message.ts";
import { callTool } from "./provider.ts";
import { polls, results, slowCheckout } from "./restarted.ts";
import { sleep, until } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";

/** Longer than any wait after which a home could still act on a message by itself. */
const KEEP_WATCHING_MS = 6.5 * 60_000;

/**
 * One server goes back while three things are open: a message that the home holds for a busy
 * linked worker, a start that this server has accepted but not begun, and a result of the linked
 * worker that the home has not read. With `coordinatorMoved` the linked machine still has the old
 * thread of the coordinator, which must not be mistaken for a sender that it can tell itself.
 * With `fromSameMachine` the linked worker sends the message that is not begun, instead of the
 * coordinator. It goes through the home, but nobody is owed a result. With `keepWatching` both
 * servers then stay up for some minutes, in which nothing more may be delivered or reported.
 */
export async function goBack(
  context: Context,
  side: "home" | "linked",
  { coordinatorMoved = false, fromSameMachine = false, keepWatching = false } = {},
): Promise<Report> {
  const { world, build, earlier, ...options } = context;
  const { home, peer, provider, toPeer, worker, coordinator } = world;
  if (!earlier) throw new Error("This needs an older release to go back to.");
  if (side === "home") await world.addLocalWorker();
  if (coordinatorMoved) await world.leaveOldCoordinator();
  const [server, starter] = side === "home" ? [home, world.localWorker] : [peer, world.manager];
  const rest = () => until("the coordinator to rest", () => world.idle(home, coordinator));
  const since = performance.now();

  const busy = await occupyWorker(world);
  const queuing = await world.userTurn("queue");
  const held = await instruct(world, queuing);
  provider.finish(queuing);
  await rest();
  if (!held.tool?.ok) throw new Error(`Not queued: ${held.tool?.error}`);

  const checkout = await slowCheckout(world, server, starter);
  const sending = fromSameMachine ? busy : await world.userTurn("send");
  const starting: Message = {
    ...track(
      world,
      fromSameMachine ? "between-agents" : "instruction",
      world.marker("instruction"),
      starter,
    ),
    receiver: server,
    ...(fromSameMachine
      ? { sender: server, senderThread: worker, from: busy.providerThreadId }
      : {}),
  };
  const words = `Made-up instruction ${starting.marker}`;
  starting.tool = await (fromSameMachine
    ? callTool(sending, "cp_agent_message", { to: starter, message: words })
    : world.instruct(sending, words, starter));
  if (!fromSameMachine) provider.finish(sending);
  await rest();
  if (!starting.tool.ok) throw new Error(`Not sent: ${starting.tool.error}`);
  await checkout.begun();

  toPeer.refuse = () => true;
  const result = world.marker("result");
  provider.finish(busy, `Made-up result ${result}`);
  await until("the worker to rest", () => world.idle(peer, worker));
  if (provider.deliveries(server.name, starting.marker).length)
    throw new Error("The agent started before its server went back.");
  if (results(world, worker, since).length)
    throw new Error("The home read the result before a server went back.");

  await server.kill("SIGTERM");
  checkout.release();
  await server.upgrade(earlier);
  toPeer.refuse = undefined;
  // The older release gets time to do with all three whatever it does.
  await polls(world, 6);
  await sleep(10_000);
  await server.upgrade(build);

  // The older release leaves no proof of what it did, so doubt is allowed and listed apart.
  const judging = { ...options, oldPeer: true };
  // A result that says the start failed is only read as a notice when that message is judged alone.
  const [first] = await settle(world, [held, starting], { ...judging, awaited: [held] });
  const [second] = await settle(world, [starting], judging);
  const own = () => results(world, worker, since).filter(({ body }) => body.includes(result));
  await until("the unread result", () => own().length > 0, options.deadlineMs).catch(() => {});
  await polls(world);
  const tally = () =>
    JSON.stringify({
      messages: [held, starting].map((message) => {
        const { deliveries, notices, pending } = gather(world, message, [message], true);
        return { deliveries, pending, notices: notices.map(({ text }) => text) };
      }),
      results: [worker, starter].map((agent) =>
        results(world, agent, since).map(({ outcome }) => outcome),
      ),
    });
  const early = tally();
  if (keepWatching) await sleep(KEEP_WATCHING_MS);
  const late = tally();
  const problems = [
    ...(late === early ? [] : [`more happened later: ${early} became ${late}`]),
    ...(await afterAnotherRestart(world, [held, starting], "SIGTERM", server)),
    ...[
      { agent: worker, ran: first!.deliveries, other: own().length },
      { agent: starter, ran: second!.deliveries, other: 0 },
    ].flatMap(({ agent, ran, other }) => {
      const count = results(world, agent, since).length - other;
      const owed = !(fromSameMachine && agent === starter);
      return count > (owed ? 1 : 0) || (owed && ran === 1 && count !== 1)
        ? [`${count} results for the message to ${agent}, which ran ${ran} times`]
        : [];
    }),
  ];
  const read = own();
  const unread: Judged = {
    marker: result,
    outcome:
      read.length === 1 ? "delivered once" : read.length ? "duplicate delivery" : "silent, lost",
    deliveries: read.length,
    deliveredAt: read[0]?.at ?? null,
    notices: [],
    seconds: null,
    blockedBy: null,
  };
  return { messages: [first!, second!, unread], problems };
}
