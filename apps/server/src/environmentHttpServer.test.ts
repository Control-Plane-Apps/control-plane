// @effect-diagnostics nodeBuiltinImport:off
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@cp/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { HttpServerRequest, HttpServerRespondable, HttpServerResponse } from "effect/unstable/http";
import type * as NetAddress from "effect/unstable/net/NetAddress";
import { describe } from "vite-plus/test";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { failEnvironmentAuthInvalid } from "./auth/http.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as EnvironmentHttpServer from "./environmentHttpServer.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { makeCommandGate } from "./serverRuntimeStartup.ts";

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-early-requests")),
    }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-early-requests-" })),
  Layer.provideMerge(NodeServices.layer),
);

/** A listening server without handlers, as it is while the other services are built. */
const start = Effect.fnUntraced(function* (options?: {
  readonly maxHeld?: number;
  readonly maxHoldMs?: number;
}) {
  const counts = yield* Queue.unbounded<number>();
  const connections = new Set<NodeNet.Socket>();
  const onConnection = (message: unknown) =>
    connections.add((message as { readonly socket: NodeNet.Socket }).socket);
  NodeDiagnosticsChannel.subscribe("net.server.socket", onConnection);
  const server = yield* EnvironmentHttpServer.make(
    // Closing waits for open connections, so let the clients, started later, end first.
    { host: "127.0.0.1", port: 0, disablePreemptiveShutdown: true },
    { ...options, onHeldChange: (count) => Queue.offerUnsafe(counts, count) },
  );
  yield* Effect.addFinalizer((exit) =>
    Effect.sync(() => {
      NodeDiagnosticsChannel.unsubscribe("net.server.socket", onConnection);
      // Closing the server waits for its connections: end them when a test timed out.
      if (Exit.hasInterrupts(exit)) connections.forEach((socket) => socket.destroy());
    }),
  );
  return {
    server,
    port: (server.address as NetAddress.InetAddress).port,
    awaitHeld: (expected: number) =>
      Queue.take(counts).pipe(Effect.repeat({ until: (count) => count === expected })),
  };
});

/** A raw client, so a test decides exactly which bytes are sent and when. */
const connect = Effect.fnUntraced(function* (port: number, ...head: ReadonlyArray<string>) {
  const chunks = yield* Queue.unbounded<string>();
  const closed = yield* Deferred.make<void>();
  let text = "";
  const socket = NodeNet.connect(port, "127.0.0.1");
  socket.on("data", (chunk) => {
    text += chunk.toString("latin1");
    Queue.offerUnsafe(chunks, text);
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    Deferred.doneUnsafe(closed, Effect.void);
    Queue.offerUnsafe(chunks, text);
  });
  socket.write([...head, "Host: 127.0.0.1", "", ""].join("\r\n"));
  yield* Effect.addFinalizer(() => Effect.sync(() => socket.destroy()));
  return {
    socket,
    received: () => text,
    closed: Deferred.await(closed),
    /** Everything received so far, once it contains the given text. */
    awaitText: (expected: string) =>
      Queue.take(chunks).pipe(Effect.repeat({ until: (all) => all.includes(expected) })),
  };
});

const upgradeHead = (token = "none") => [
  "GET /ws HTTP/1.1",
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  `Authorization: Bearer ${token}`,
];

/** A masked client text frame. The zero mask leaves the text readable. */
const frame = (text: string) =>
  Buffer.concat([Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);

const recordRequests = (handled: Array<string>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    handled.push(`${request.method} ${request.url}`);
    return HttpServerResponse.text(`body:${yield* request.text}`);
  });

const assertRefused = (response: string) => {
  assert.match(response, /^HTTP\/1\.1 503 /);
  assert.match(response, /\r\nRetry-After: 1\r\n/i);
};

describe("requests that arrive before the handlers are attached", () => {
  it.live("answers an early GET once, and in front of later requests", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* start();
      const early = yield* connect(port, "GET /early HTTP/1.1");
      yield* awaitHeld(1);

      const handled: Array<string> = [];
      yield* server.serve(recordRequests(handled));
      const late = yield* connect(port, "GET /late HTTP/1.1");

      assert.match(yield* late.awaitText("body:"), /^HTTP\/1\.1 200 /);
      assert.match(yield* early.awaitText("body:"), /^HTTP\/1\.1 200 /);
      assert.deepEqual(handled, ["GET /early", "GET /late"]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps an early POST body whole when it arrives in parts", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* start();
      const first = "a".repeat(100_000);
      const second = "b".repeat(100_000);
      const early = yield* connect(port, "POST /early HTTP/1.1", "Content-Length: 200000");
      early.socket.write(first);
      yield* awaitHeld(1);
      early.socket.write(second);

      yield* server.serve(recordRequests([]));

      const response = yield* early.awaitText("b".repeat(100_000));
      assert.isTrue(response.endsWith(`body:${first}${second}`));
    }).pipe(Effect.scoped),
  );

  it.live("checks an early WebSocket's sign-in only once the server is ready", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const valid = yield* auth.issueSession();
      const revoked = yield* auth.issueSession();
      yield* auth.revokeSession(revoked.sessionId);
      const gate = yield* makeCommandGate;
      const waiting = yield* Queue.unbounded<void>();
      const { server, port, awaitHeld } = yield* start();

      const accepted = yield* connect(port, ...upgradeHead(valid.token));
      yield* awaitHeld(1);
      const refused = yield* connect(port, ...upgradeHead(revoked.token));
      yield* awaitHeld(2);
      accepted.socket.write(frame("one"));
      accepted.socket.write(frame("two"));

      const messages = yield* Queue.unbounded<string>();
      yield* server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* Queue.offer(waiting, undefined);
          yield* gate.awaitCommandReady;
          yield* auth
            .authenticateWebSocketUpgrade(request)
            .pipe(Effect.catch(() => failEnvironmentAuthInvalid("invalid_credential")));
          const { pull } = yield* (yield* request.upgrade).reader;
          for (;;) {
            for (const message of yield* pull) yield* Queue.offer(messages, String(message));
          }
        }).pipe(
          Effect.catchTags({
            EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
            SocketError: () => Effect.succeed(HttpServerResponse.empty()),
          }),
          Effect.orDie,
        ),
      );
      yield* Queue.take(waiting);
      yield* Queue.take(waiting);
      assert.equal(accepted.received() + refused.received(), "");

      yield* gate.signalCommandReady;
      assert.match(yield* refused.awaitText("\r\n\r\n"), /^HTTP\/1\.1 401 /);
      assert.match(yield* accepted.awaitText("\r\n\r\n"), /^HTTP\/1\.1 101 /);
      assert.equal(yield* Queue.take(messages), "one");
      assert.equal(yield* Queue.take(messages), "two");
      // Shutdown waits for a WebSocket client to confirm the close; this one cannot.
      accepted.socket.destroy();
    }).pipe(Effect.scoped, Effect.provide(authLayer)),
  );

  it.live("drops requests whose client gave up, even with a broken connection", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* start();
      const post = yield* connect(port, "POST /early HTTP/1.1", "Content-Length: 1");
      yield* awaitHeld(1);
      const upgrade = yield* connect(port, ...upgradeHead());
      yield* awaitHeld(2);
      const brokenUpgrade = yield* connect(port, ...upgradeHead());
      yield* awaitHeld(3);
      post.socket.destroy();
      yield* awaitHeld(2);
      upgrade.socket.destroy();
      yield* awaitHeld(1);
      brokenUpgrade.socket.resetAndDestroy();
      yield* awaitHeld(0);

      const handled: Array<string> = [];
      yield* server.serve(recordRequests(handled));
      const late = yield* connect(port, "GET /late HTTP/1.1");
      yield* late.awaitText("body:");
      assert.deepEqual(handled, ["GET /late"]);
    }).pipe(Effect.scoped),
  );

  it.live("answers 503 at once when too many are waiting", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* start({ maxHeld: 1 });
      const early = yield* connect(port, "GET /early HTTP/1.1");
      yield* awaitHeld(1);
      const request = yield* connect(port, "POST /extra HTTP/1.1", "Content-Length: 1");
      const upgrade = yield* connect(port, ...upgradeHead());
      yield* request.closed;
      yield* upgrade.closed;
      assertRefused(request.received());
      assertRefused(upgrade.received());

      const handled: Array<string> = [];
      yield* server.serve(recordRequests(handled));
      yield* early.awaitText("body:");
      assert.deepEqual(handled, ["GET /early"]);
    }).pipe(Effect.scoped),
  );

  it.live("answers 503 when the wait is too long", () =>
    Effect.gen(function* () {
      const { server, port } = yield* start({ maxHoldMs: 1 });
      const request = yield* connect(port, "GET /early HTTP/1.1");
      const upgrade = yield* connect(port, ...upgradeHead());
      yield* request.closed;
      yield* upgrade.closed;
      assertRefused(request.received());
      assertRefused(upgrade.received());

      const handled: Array<string> = [];
      yield* server.serve(recordRequests(handled));
      const late = yield* connect(port, "GET /late HTTP/1.1");
      yield* late.awaitText("body:");
      assert.deepEqual(handled, ["GET /late"]);
    }).pipe(Effect.scoped),
  );

  it.live("answers 503 and closes everything when startup fails", () =>
    Effect.gen(function* () {
      const clients: Array<Effect.Success<ReturnType<typeof connect>>> = [];
      const outer = yield* Effect.scope;
      const startup = yield* Effect.gen(function* () {
        const { port, awaitHeld } = yield* start();
        for (const head of [["GET /early HTTP/1.1"], upgradeHead()]) {
          clients.push(yield* connect(port, ...head).pipe(Scope.provide(outer)));
          yield* awaitHeld(clients.length);
        }
        return yield* Effect.fail("startup failed");
      }).pipe(Effect.scoped, Effect.exit);

      assert.isTrue(Exit.isFailure(startup));
      for (const client of clients) {
        yield* client.closed;
        assertRefused(client.received());
      }
    }).pipe(Effect.scoped),
  );
});
