// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { describe } from "vite-plus/test";

import { createEnvironmentHttpServer } from "./environmentHttpServer.ts";

const listen = Effect.gen(function* () {
  const held = yield* Queue.unbounded<void>();
  const node = createEnvironmentHttpServer({ onHeld: () => Queue.offerUnsafe(held, undefined) });
  const server = yield* NodeHttpServer.make(() => node, {
    host: "127.0.0.1",
    port: 0,
    disablePreemptiveShutdown: true,
  });
  // Closing the server waits for its connections, so a failed test must end them.
  const sockets = new Set<NodeNet.Socket>();
  node.on("connection", (socket) => sockets.add(socket));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const socket of sockets) socket.destroy();
    }),
  );
  const { port } = node.address() as NodeNet.AddressInfo;
  return { node, server, port, awaitHeld: Queue.take(held) };
});

/** Sends a request now and completes with its status and body once answered. */
const send = (port: number, method: string, path: string, body?: string) =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<string>();
    const request = NodeHttp.request(
      { host: "127.0.0.1", port, method, path, agent: false },
      (response) => {
        let text = "";
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          Deferred.doneUnsafe(answer, Effect.succeed(`${response.statusCode} ${text}`)),
        );
      },
    );
    request.on("error", (error) => Deferred.doneUnsafe(answer, Effect.die(error)));
    request.end(body);
    yield* Effect.addFinalizer(() => Effect.sync(() => request.destroy()));
    return { request, answer: Deferred.await(answer) };
  });

describe("createEnvironmentHttpServer", () => {
  it.effect("answers requests that arrived before the routes were attached", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* listen;
      const early = yield* send(port, "GET", "/early");
      yield* awaitHeld;
      const posted = yield* send(port, "POST", "/posted", "body");
      yield* awaitHeld;

      const handled: Array<string> = [];
      yield* server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          handled.push(request.url);
          return HttpServerResponse.text(`${request.url} ${yield* request.text}`);
        }),
      );

      // Held requests run first, so once a later one is answered they have started.
      const late = yield* send(port, "GET", "/late");
      assert.equal(yield* late.answer, "200 /late ");
      assert.deepEqual(handled, ["/early", "/posted", "/late"]);
      assert.equal(yield* early.answer, "200 /early ");
      assert.equal(yield* posted.answer, "200 /posted body");
    }).pipe(Effect.scoped),
  );

  it.effect("opens a WebSocket requested before the routes were attached", () =>
    Effect.gen(function* () {
      const { server, port, awaitHeld } = yield* listen;
      const message = yield* Deferred.make<string>();
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      socket.addEventListener("error", () =>
        Deferred.doneUnsafe(message, Effect.die("The WebSocket did not open.")),
      );
      socket.addEventListener("message", (event) =>
        Deferred.doneUnsafe(message, Effect.succeed(String(event.data))),
      );
      yield* awaitHeld;

      const handled: Array<string> = [];
      yield* server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          handled.push(request.url);
          if (request.url !== "/ws") return HttpServerResponse.empty();
          const upgraded = yield* request.upgrade;
          yield* upgraded.reader;
          const { write } = yield* upgraded.writer;
          yield* write("hello");
          return HttpServerResponse.empty();
        }),
      );

      const late = yield* send(port, "GET", "/late");
      assert.equal(yield* late.answer, "204 ");
      assert.deepEqual(handled, ["/ws", "/late"]);
      assert.equal(yield* Deferred.await(message), "hello");
    }).pipe(Effect.scoped),
  );

  it.effect("never runs an early request whose client already gave up", () =>
    Effect.gen(function* () {
      const { node, port, awaitHeld } = yield* listen;
      const connection = yield* Deferred.make<NodeNet.Socket>();
      node.once("connection", (socket) => Deferred.doneUnsafe(connection, Effect.succeed(socket)));
      const abandoned = yield* send(port, "POST", "/abandoned", "body");
      yield* awaitHeld;
      const serverSide = yield* Deferred.await(connection);
      const closed = yield* Deferred.make<void>();
      serverSide.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
      abandoned.request.destroy();
      yield* Deferred.await(closed);
      const waiting = yield* send(port, "GET", "/waiting");
      yield* awaitHeld;

      const handled: Array<string | undefined> = [];
      node.on("request", (request, response) => {
        handled.push(request.url);
        response.end();
      });

      const late = yield* send(port, "GET", "/late");
      assert.equal(yield* late.answer, "200 ");
      assert.deepEqual(handled, ["/waiting", "/late"]);
      assert.equal(yield* waiting.answer, "200 ");
    }).pipe(Effect.scoped),
  );
});
