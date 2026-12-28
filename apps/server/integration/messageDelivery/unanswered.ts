/**
 * The linked machine dies or shuts down when it has stored a message that its home sent, and
 * before it answers. An older home then reports the message as not arrived and never asks
 * again, so the machine must not run it after its restart.
 */
import { afterAnotherRestart } from "./cutOff.ts";
import { prepare, settle, track, type Shipment } from "./message.ts";
import { callTool } from "./provider.ts";
import { until, type SandboxServer } from "./sandbox.ts";
import type { Context, Report } from "./scenarios.ts";
import type { World } from "./world.ts";

/**
 * `instruction` and `queued` go to the worker, straight away or once it is free. The other two
 * go to the idle manager on the linked machine, with `cp_thread_send` or `cp_agent_message`.
 */
export const UNANSWERED = [
  "instruction",
  "queued",
  "manager-instruction",
  "manager-message",
] as const;
export type Unanswered = (typeof UNANSWERED)[number];

/** Whether the machine has stored a message that has not reached its agent. */
function isStored(peer: SandboxServer, marker: string): boolean {
  const rows = (sql: string, ...params: Array<string>) => peer.peek(sql, ...params).length > 0;
  // An older machine keeps no list of what is still to start, only the message itself.
  if (!rows("SELECT 1 FROM sqlite_master WHERE name = 'waiting_turn_starts'"))
    return rows("SELECT 1 FROM projection_thread_messages WHERE instr(text, ?) > 0", marker);
  return rows(
    `SELECT 1 FROM waiting_turn_starts w JOIN projection_thread_messages m
       ON m.thread_id = w.thread_id AND m.message_id = w.message_id
     WHERE instr(m.text, ?) > 0 AND w.handed_over_at IS NULL`,
    marker,
  );
}

async function prepareSend(world: World, send: Unanswered): Promise<Shipment> {
  if (send === "instruction" || send === "queued") return prepare(world, send);
  const turn = await world.userTurn("send");
  const message = track(world, "instruction", world.marker("instruction"), world.manager);
  const text = `Made-up instruction ${message.marker}`;
  return {
    message,
    link: world.toPeer,
    match: (request) => request.method === "POST" && request.body.includes(message.marker),
    fire: async () => {
      message.tool = await (send === "manager-instruction"
        ? world.instruct(turn, text, world.manager)
        : callTool(turn, "cp_agent_message", { to: world.manager, message: text }));
      world.provider.finish(turn);
    },
  };
}

export async function stopBeforeAnswer(
  { world, ...options }: Context,
  send: Unanswered,
  signal: "SIGKILL" | "SIGTERM",
): Promise<Report> {
  const { peer } = world;
  // Stopping a server at an exact step can miss it. Then that message simply arrived.
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const { message, link, match, fire } = await prepareSend(world, send);
    const from = link.seen.length;
    const answered = () => link.seen.slice(from).find(match)?.status != null;
    let stopped: Promise<boolean> | undefined;
    void link.arm({
      match,
      phase: "before",
      // Not awaited: the request goes on to the machine while this waits for it to be stored.
      run: () => {
        stopped = peer.stopWhen(() => isStored(peer, message.marker), answered, signal);
      },
    });
    const fired = fire();
    await until("the message to leave", () => stopped !== undefined, 60_000);
    const hit = (await stopped) === true;
    // A machine that shuts down normally may still get its answer out. That is a valid end too.
    const inTime = hit && (signal === "SIGTERM" || !answered());
    if (hit) await peer.start();
    await fired;
    const messages = await settle(world, [message], options);
    if (inTime)
      return { messages, problems: await afterAnotherRestart(world, [message], signal, peer) };
    await world.quiet();
  }
  throw new Error("The machine was never stopped between storing the message and its answer.");
}
