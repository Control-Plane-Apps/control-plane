// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import { guardHttpResponseWriteErrors } from "./httpResponseErrorGuard.ts";

type HeldRequest =
  | [NodeHttp.IncomingMessage, NodeHttp.ServerResponse]
  | [NodeHttp.IncomingMessage, NodeStream.Duplex, Buffer];

/**
 * Keeps events that arrive before the first real listener, then hands them to
 * it in arrival order. An entry whose client has gone is dropped, so a request
 * the client gave up on (and may have sent again) never runs.
 */
function holdUntilHandled(
  server: NodeHttp.Server,
  event: "request" | "upgrade",
  onHeld: (() => void) | undefined,
) {
  const held = new Set<HeldRequest>();
  const hold = (...entry: HeldRequest) => {
    held.add(entry);
    // The response for a request, the raw socket for an upgrade.
    entry[1].once("close", () => held.delete(entry));
    onHeld?.();
  };
  const release = (added: string | symbol, listener: (...args: HeldRequest) => void) => {
    if (added !== event) return;
    server.off(event, hold);
    server.off("newListener", release);
    // "newListener" fires just before the listener is attached.
    queueMicrotask(() => {
      for (const entry of held) {
        held.delete(entry);
        listener.apply(server, entry);
      }
    });
  };
  server.on(event, hold);
  server.on("newListener", release);
}

/**
 * The environment's Node server. Its port opens before the database and the
 * other services are built, and the routes attach only after them. Node treats
 * a request as handled once any listener exists (the write error guard is one),
 * so without the hold a request arriving in between would never be answered.
 *
 * Attach nothing but the application's own handler to "request" or "upgrade":
 * the first listener added receives everything held so far.
 */
export function createEnvironmentHttpServer(options?: {
  /** Called each time a request or upgrade is held. */
  readonly onHeld?: () => void;
}): NodeHttp.Server {
  const server = guardHttpResponseWriteErrors(NodeHttp.createServer());
  holdUntilHandled(server, "request", options?.onHeld);
  holdUntilHandled(server, "upgrade", options?.onHeld);
  return server;
}
