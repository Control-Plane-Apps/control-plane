/**
 * The home server dies or shuts down while its coordinator sends an instruction, so the
 * coordinator never gets an answer. Then it does nothing, or says the same words again.
 */
import { arrivals, gather, settle, track, type Judged, type Message } from "./message.ts";
import { callTool, type ToolOutcome, type Turn } from "./provider.ts";
import { sleep, until } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";
import { isReport } from "./verdict.ts";
import type { World } from "./world.ts";

type Signal = "SIGKILL" | "SIGTERM";
export interface CutOff {
  readonly signal: Signal;
  /** Where the recipient runs. */
  readonly target: "linked" | "local";
  readonly tool: "cp_thread_send" | "cp_agent_message";
  /**
   * `unsent`: the send is on record but nothing has left. `before`: the request has left the
   * home server but never arrived. `during`: the recipient has it, the sender does not know.
   */
  readonly phase: "unsent" | "before" | "during";
  /**
   * What happens after the restart, in the coordinator's turn that continues.
   * `again`: after the coordinator was told the outcome, it sends the words once more on purpose.
   * `second-crash`: another one before the repeat. `unreachable`: a repeat while the link is down.
   */
  readonly after: "nothing" | "repeat" | "again" | "second-crash" | "unreachable";
}

const TARGETS = ["linked", "local"] as const;
const TOOLS = ["cp_thread_send", "cp_agent_message"] as const;
export const CUT_OFF: ReadonlyArray<CutOff> = TOOLS.flatMap((tool) => [
  ...TARGETS.flatMap((target) =>
    (["unsent", "before", "during"] as const)
      .filter((phase) => target === "linked" || phase !== "before")
      .flatMap((phase) =>
        (["nothing", "repeat", "again", "second-crash", "unreachable"] as const)
          // A message that left but did not arrive is sent again by the server, without a word.
          .filter((after) => after !== "again" || phase !== "before")
          .filter((after) => after !== "unreachable" || (target === "linked" && phase !== "unsent"))
          .map((after) => ({ signal: "SIGKILL", target, tool, phase, after }) as const),
      ),
  ),
  ...TARGETS.flatMap((target) =>
    (["unsent", "during"] as const).flatMap((phase) =>
      (["nothing", "repeat"] as const).map(
        (after) => ({ signal: "SIGTERM", target, tool, phase, after }) as const,
      ),
    ),
  ),
]);

export const cutOffId = ({ signal, target, tool, phase, after }: CutOff) =>
  `${signal === "SIGKILL" ? "4-home-killed" : "9-home-shut-down"}/${target}/${tool}/${phase}/${after}`;

/** Stops and starts the home server once more. Nothing may be delivered or reported again. */
export async function afterAnotherRestart(
  world: World,
  messages: ReadonlyArray<Message>,
  signal: Signal,
): Promise<ReadonlyArray<string>> {
  const { home, toPeer, coordinator } = world;
  const count = () =>
    JSON.stringify(
      messages.map((message) => {
        const { deliveries, notices } = gather(world, message, messages, false);
        return { deliveries, notices: notices.map(({ meaning, text }) => `${meaning}: ${text}`) };
      }),
    );
  const before = count();
  await home.kill(signal);
  await home.start();
  const polls = toPeer.polls;
  await until(
    "three polls after another restart",
    () => toPeer.polls >= polls + 3 && world.idle(home, coordinator),
    120_000,
  );
  const now = count();
  return before === now ? [] : [`another restart changed ${before} to ${now}`];
}

interface OpenRow {
  readonly message_id: string | null;
  readonly stored: number;
}
/** The record of a send whose call has not ended, and whether this server has the message. */
const openRow = ({ home }: World, marker: string) =>
  home.peek<OpenRow>(
    `SELECT o.message_id, EXISTS (SELECT 1 FROM projection_thread_messages m
       WHERE m.message_id = o.message_id) AS stored
     FROM open_sends o WHERE instr(o.text, ?) > 0 AND o.cut_at IS NULL`,
    marker,
  )[0];

export async function cutOffSend(
  { world, ...options }: Context,
  { signal, target, tool, phase, after }: CutOff,
): Promise<Report> {
  const { home, provider, toPeer, coordinator } = world;
  if (target === "local") await world.addLocalWorker();
  const recipient = target === "local" ? world.localWorker : world.worker;
  const problems: Array<string> = [];
  const call = (turn: Turn, words: string): Promise<ToolOutcome> =>
    callTool(turn, tool, {
      [tool === "cp_thread_send" ? "threadId" : "to"]: recipient,
      message: words,
    });
  const begin = (turn: Turn, marker: string): Message => ({
    ...track(world, "instruction", marker, recipient),
    ...(target === "local" ? { receiver: home } : {}),
    from: turn.providerThreadId,
  });
  const rest = () => until("the coordinator to rest", () => world.idle(home, coordinator));

  let message!: Message;
  let words = "";
  let continues = 0;
  const continued = async () => {
    const turn = await until("the continued turn", () =>
      provider.turns
        .slice(continues)
        .find((item) => !item.text && item.providerThreadId === message.from),
    );
    await world.recorded(home, coordinator);
    return turn;
  };
  // Stopping a server at an exact step can miss it. Then that message simply arrived.
  for (let attempt = 1, hit = false; !hit; attempt += 1) {
    if (attempt > 8) throw new Error("The server was never stopped at the right step.");
    const turn = await world.userTurn("send");
    message = begin(turn, world.marker("instruction"));
    words = `Made-up instruction ${message.marker}`;
    if (after !== "nothing") provider.holdContinued = turn.providerThreadId;
    continues = provider.turns.length;
    const viaLink = target === "linked" && phase !== "unsent";
    const struck = viaLink
      ? toPeer
          .arm({
            match: (request) => request.method === "POST" && request.body.includes(message.marker),
            phase: phase === "before" ? "before" : "during",
            drop: true,
            run: () => home.kill(signal),
          })
          .then(() => true)
      : home.stopWhen(
          () => {
            const row = openRow(world, message.marker);
            return phase === "unsent" ? row?.message_id === null : row?.stored === 1;
          },
          () => message.tool !== undefined,
          signal,
        );
    const sent = call(turn, words).then((outcome) => (message.tool = outcome));
    hit = await struck;
    await sent;
    if (hit) break;
    provider.finish(turn);
    await settle(world, [message], options);
    await rest();
  }
  if (signal === "SIGKILL" && message.tool?.ok !== null)
    throw new Error("The coordinator got an answer, so nothing was cut off.");
  // Down from the start, or the server would find out what became of the message first.
  if (after === "unreachable") toPeer.refuse = () => true;
  await home.start();

  // A normal shutdown may still answer the call. Then there is nothing to repeat.
  const unanswered = message.tool?.ok === null;
  if (after !== "nothing") {
    let turn = await continued();
    if (after === "second-crash") {
      continues = provider.turns.length;
      await home.kill();
      await home.start();
      turn = await continued();
    }
    let refused = false;
    if (unanswered && !(after === "again" && phase === "unsent")) {
      message.tool = await call(turn, words);
      const { ok, error = "" } = message.tool as { ok: boolean | null; error?: string };
      refused = ok === false && /already delivered/.test(error);
      if (after === "unreachable") {
        if (ok !== false || !/may have arrived/.test(error))
          problems.push(`the repeat was not told that it may have arrived: ${ok} ${error}`);
        toPeer.refuse = undefined;
      } else if (signal === "SIGKILL") {
        // On the same server a stored message may not have started yet. Then a repeat may replace it.
        if (phase === "during" && !refused && target === "linked")
          problems.push(`the repeat was not refused as delivered: ${ok} ${error}`);
        if (phase === "unsent" && !ok) problems.push(`the repeat was refused: ${error}`);
        if (phase === "before" && !ok && !refused)
          problems.push(`the repeat was refused: ${error}`);
      }
    }
    if (after === "again" && refused) {
      const first = await settle(world, [message], options);
      const next = begin(turn, message.marker);
      next.tool = await call(turn, words);
      return finishAgain(turn, first, next);
    }
    provider.holdContinued = "";
    if (after === "again" && phase === "unsent") {
      // Nothing may be reported while the turn is open, because it could still repeat the words.
      const polls = toPeer.polls;
      await until("three polls", () => toPeer.polls >= polls + 3);
      if (provider.turns.some((item) => isReport(item.text) && item.text.includes(message.marker)))
        problems.push("reported before the coordinator's turn was over");
    }
    provider.finish(turn);
  }
  const messages = await settle(world, [message], options);
  if (after === "again" && phase === "unsent") {
    await rest();
    const turn = await world.userTurn("again");
    const next = begin(turn, message.marker);
    next.tool = await call(turn, words);
    return finishAgain(turn, messages, next);
  }
  await rest();
  const [only] = messages;
  if (signal === "SIGKILL" && phase === "unsent" && after === "nothing") {
    if (only!.outcome !== "reported once" || !/it did not arrive/.test(only!.notices[0]!.text))
      problems.push("a message that never left was not reported as not arrived");
  } else if (signal === "SIGKILL" && target === "linked" && only!.deliveries !== 1)
    problems.push("the message was not delivered");
  problems.push(...(await afterAnotherRestart(world, [message], signal)));
  return { messages, problems };

  /** The words were sent on purpose a second time, so they count as a message of their own. */
  async function finishAgain(
    turn: Turn,
    first: ReadonlyArray<Judged>,
    next: Message,
  ): Promise<Report> {
    provider.holdContinued = "";
    provider.finish(turn);
    const [second] = await settle(world, [next], options);
    if (second!.outcome !== "delivered once")
      problems.push(
        `the deliberate second send: ${second!.outcome}, answered ${JSON.stringify(next.tool)}`,
      );
    await sleep(0);
    await rest();
    const total = arrivals(world, message).length;
    if (total !== first[0]!.deliveries + 1) problems.push(`${total} deliveries in all`);
    problems.push(...(await afterAnotherRestart(world, [message, next], signal)));
    return { messages: [...first, second!], problems };
  }
}
