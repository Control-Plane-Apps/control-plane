// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - runs in Node event callbacks.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServer from "effect/unstable/http/HttpServer";

import { guardHttpResponseWriteErrors } from "./httpResponseErrorGuard.ts";

const MAX_HELD = 256;
/** Shorter than the clients' 10 second timeout, so they get an answer instead. */
const MAX_HOLD_MS = 8_000;
const RETRY_AFTER_SECONDS = "1";

type RequestArgs = [NodeHttp.IncomingMessage, NodeHttp.ServerResponse];
type UpgradeArgs = [NodeHttp.IncomingMessage, NodeStream.Duplex, Buffer];

interface Held {
  readonly event: "request" | "upgrade";
  readonly args: RequestArgs | UpgradeArgs;
  readonly timer: NodeJS.Timeout;
}

interface HoldOptions {
  readonly maxHeld?: number;
  readonly maxHoldMs?: number;
  /** Called with the number held whenever it changes. */
  readonly onHeldChange?: (count: number) => void;
}

/** Answers 503 and closes the connection. */
function refuse(args: RequestArgs | UpgradeArgs) {
  if (args.length === 3) {
    const socket = args[1];
    socket.once("finish", () => socket.destroy());
    socket.resume();
    socket.end(
      `HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${RETRY_AFTER_SECONDS}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    return;
  }
  const [request, response] = args;
  request.resume();
  response
    .writeHead(503, {
      "Retry-After": RETRY_AFTER_SECONDS,
      Connection: "close",
      "Content-Length": "0",
    })
    .end();
}

/**
 * Keeps requests and upgrades that arrive before the application attaches its
 * handlers, then passes them on in arrival order. Bodies and early upgrade
 * bytes stay unread in their streams. The first listener added for an event
 * takes over, and nothing of the hold remains on the server for it after that.
 *
 * Returns a function that refuses everything still held and all that follows.
 */
function holdEarlyRequests(server: NodeHttp.Server, options: HoldOptions): () => void {
  const maxHeld = options.maxHeld ?? MAX_HELD;
  const held = new Set<Held>();
  let closed = false;

  /** False when the entry was already passed on, refused or dropped. */
  const take = (entry: Held) => {
    if (!held.delete(entry)) return false;
    clearTimeout(entry.timer);
    options.onHeldChange?.(held.size);
    return true;
  };

  const holdEvent = (event: Held["event"]) => {
    const hold = (...args: Held["args"]) => {
      if (closed || held.size >= maxHeld) return refuse(args);
      const entry: Held = {
        event,
        args,
        timer: setTimeout(() => {
          if (take(entry)) refuse(args);
        }, options.maxHoldMs ?? MAX_HOLD_MS),
      };
      held.add(entry);
      // A client that gave up may have sent the request again: never run it.
      args[1].once("close", () => take(entry));
      if (args.length === 3) {
        // Node leaves an upgraded socket half open when the client goes away.
        const socket = args[1];
        socket.once("end", () => {
          if (take(entry)) socket.destroy();
        });
      }
      options.onHeldChange?.(held.size);
    };
    const release = (added: string | symbol, listener: (...args: Held["args"]) => void) => {
      if (added !== event) return;
      server.off(event, hold);
      server.off("newListener", release);
      // "newListener" fires just before the listener is attached.
      queueMicrotask(() => {
        for (const entry of held) {
          if (entry.event === event && take(entry)) listener.apply(server, entry.args);
        }
      });
    };
    server.on(event, hold);
    server.on("newListener", release);
  };
  holdEvent("request");
  holdEvent("upgrade");

  return () => {
    closed = true;
    for (const entry of held) {
      if (take(entry)) refuse(entry.args);
    }
  };
}

/**
 * The environment's HTTP server. Its port opens before the database and the
 * other services are built, so that a second server fails before touching
 * them, and the routes attach only afterwards. Node treats a request as
 * handled once any listener exists (the write error guard is one), so without
 * the hold a request arriving in between would never be answered.
 */
export const make = Effect.fnUntraced(function* (
  options: NodeHttpServer.Options,
  holdOptions: HoldOptions = {},
) {
  const node = guardHttpResponseWriteErrors(NodeHttp.createServer());
  const close = holdEarlyRequests(node, holdOptions);
  const server = yield* NodeHttpServer.make(() => node, options);
  // Runs before the server's own finalizer, which waits for open connections.
  yield* Effect.addFinalizer(() => Effect.sync(close));
  return server;
});

export const layer = (options: NodeHttpServer.Options) =>
  Layer.mergeAll(
    Layer.effect(HttpServer.HttpServer, make(options)),
    NodeHttpServer.layerHttpServices,
  );
