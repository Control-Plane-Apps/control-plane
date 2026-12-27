// @effect-diagnostics nodeBuiltinImport:off - only types, for the socket under the WebSocket.
/**
 * WebSocket route of the shared browser: one browser per thread, on the machine
 * where it runs, watched and controlled from other devices.
 *
 * The browser behind it holds real logins, so this file decides who may connect
 * and as what, and cuts a connection the moment its session is revoked or
 * expires. `/ws` does that for paired devices only, so this route does its own
 * check for every kind of session. `BrowserStreamHub.ts` passes the messages on.
 *
 * Messages hold passwords and pictures. Nothing here is traced, and failures are
 * never logged with their cause.
 */
import type * as NodeHttp from "node:http";

import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  ThreadId,
  type AuthSessionId,
} from "@cp/contracts";
import {
  BROWSER_STREAM_CLOSE,
  BROWSER_STREAM_LIMITS as LIMITS,
  BROWSER_STREAM_PATH,
  BrowserStreamFormatError,
  ownerToServer,
  viewerToServer,
  type BrowserStreamCloseReason,
} from "@cp/shared/browserStream";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import * as Socket from "effect/unstable/socket/Socket";

import { UNTAGGED_LINK_SUBJECT, linkSubjectHolder } from "../agentMachines/linkToken.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { DESKTOP_RENDERER_ORIGINS } from "../http.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import {
  BrowserStreamHub,
  type OwnerHello,
  type StreamSide,
  type StreamSocket,
  type ViewerHello,
} from "./BrowserStreamHub.ts";

/** Subject of the session only this machine's own app gets, over private IPC. */
const OWN_APP_SUBJECT = "desktop-bootstrap";
/** Finds a revoke made by another process, such as the command line. */
const SESSION_CHECK_INTERVAL = Duration.seconds(30);
const SESSION_READ_ATTEMPTS = 3;
/** Largest frame while reading it: the longest text message, in bytes. */
const MAX_FRAME_BYTES = LIMITS.messageLength * 3 + 64 * 1024;
const MAX_HELLO_BYTES = 64 * 1024;
/** Unsent bytes after which a connection counts as dead. Pictures alone never get here. */
const MAX_VIEWER_BACKLOG_BYTES = 32 * 1024 * 1024;
const MAX_OWNER_BACKLOG_BYTES = 64 * 1024 * 1024;
/** A cut connection with more than this unsent would go on showing the page. */
const MAX_CLOSING_BACKLOG_BYTES = 64 * 1024;
const CLOSE_HANDSHAKE_LIMIT = Duration.seconds(1);

const isStreamRequest = (request: HttpServerRequest.HttpServerRequest) =>
  request.url.split(/[?#]/, 1)[0] === BROWSER_STREAM_PATH;

/** Provide to the HTTP server itself: its request span starts before any route runs. */
export const browserStreamUntracedLayer = Layer.succeed(
  HttpMiddleware.TracerDisabledWhen,
  isStreamRequest,
);

/**
 * Whether a page of another origin opened this with the person's cookie. Every
 * localhost port is the same site for SameSite=Lax, so the cookie alone does not
 * stop one. Tickets and tokens are never sent by a browser on its own.
 */
const isForeignPage = (
  request: HttpServerRequest.HttpServerRequest,
  config: ServerConfig.ServerConfig["Service"],
): boolean => {
  const { origin, host, authorization } = request.headers;
  if (origin === undefined || authorization !== undefined) return false;
  const url = HttpServerRequest.toURL(request);
  if (Option.isSome(url) && url.value.searchParams.get("wsTicket")?.trim()) return false;
  const known = [
    ...DESKTOP_RENDERER_ORIGINS,
    ...config.devAllowedOrigins,
    ...(config.devUrl ? [config.devUrl.origin] : []),
  ];
  if (known.includes(origin)) return false;
  const forwardedHost = request.headers["x-forwarded-host"];
  return !URL.canParse(origin) || ![host, forwardedHost].includes(new URL(origin).host);
};

type Hello =
  | { readonly role: "owner"; readonly message: OwnerHello }
  | { readonly role: "viewer"; readonly message: ViewerHello };

/** Only a viewer names a thread. The role is a request: the session decides. */
const readHello = (data: string | Uint8Array): Hello => {
  if (typeof data !== "string") throw new BrowserStreamFormatError("bad-binary", "hello");
  try {
    const message = viewerToServer.decode(data);
    if (message.type === "hello") return { role: "viewer", message };
  } catch (error) {
    const isOwner =
      error instanceof BrowserStreamFormatError &&
      error.problem === "missing-field" &&
      error.field.endsWith("(hello).threadId");
    if (!isOwner) throw error;
    const message = ownerToServer.decode(data);
    if (message.type === "hello") return { role: "owner", message };
  }
  throw new BrowserStreamFormatError("unknown-value", "hello");
};

/** One entry for each open connection, so a revoke in this process reaches it at once. */
interface OpenConnection {
  readonly sessionId: AuthSessionId;
  readonly sessionRemoved: (now: number) => void;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const threads = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const { label } = yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor;
  const machine = label
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 64);
  const hub = new BrowserStreamHub(machine || "this computer");
  const open = new Set<OpenConnection>();

  // Both run for as long as the server, and start before the first connection.
  yield* sessions.streamChanges.pipe(
    Stream.runForEach((change) =>
      change.type === "clientRemoved"
        ? Effect.map(Clock.currentTimeMillis, (now) => {
            for (const connection of open) {
              if (connection.sessionId === change.sessionId) connection.sessionRemoved(now);
            }
          })
        : Effect.void,
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* engine.streamDomainEvents.pipe(
    Stream.runForEach((event) =>
      event.type === "thread.deleted" || event.type === "thread.archived"
        ? Effect.sync(() => hub.threadGone(event.aggregateId))
        : Effect.void,
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  /** The rule `subscribeThread` uses: the thread exists and is not archived. */
  const canOpenThread = (threadId: string) =>
    threads.getThreadShellById(ThreadId.make(threadId)).pipe(Effect.map(Option.isSome));

  const connect = Effect.fnUntraced(function* (
    request: HttpServerRequest.HttpServerRequest,
    session: EnvironmentAuth.AuthenticatedSession,
  ) {
    const isOwnApp = config.mode === "desktop" && session.subject === OWN_APP_SUBJECT;
    const isLinkedMachine =
      session.subject === UNTAGGED_LINK_SUBJECT || linkSubjectHolder(session.subject) !== null;
    const canView =
      !isLinkedMachine &&
      session.scopes.includes(AuthTerminalOperateScope) &&
      session.scopes.includes(AuthOrchestrationReadScope);

    const source = request.source as NodeHttp.IncomingMessage;
    const tcp = source.socket;
    // Pictures are compressed already. Without a compression queue the unsent bytes
    // are all in the TCP socket, where they can be counted.
    delete source.headers["sec-websocket-extensions"];
    const webSocket = yield* request.upgrade;
    const { pull } = yield* webSocket.reader;
    const writer = yield* webSocket.writer;

    const finished = yield* Deferred.make<void>();
    let ended: BrowserStreamCloseReason | null = null;
    let side: StreamSide | null = null;
    let expiresAt = Number.POSITIVE_INFINITY;
    let threadId: string | null = null;
    let lastMessageAt = yield* Clock.currentTimeMillis;
    let countedSince = lastMessageAt;
    let counted = 0;
    let unreadBytes = 0;
    const isOpen = () => ended === null;

    // The writer only suspends before the socket is open, which it is.
    const write = (data: string | Uint8Array | Socket.CloseEvent) => {
      Effect.runSyncExit(writer.write(data));
    };
    const end = (reason: BrowserStreamCloseReason) => {
      if (ended !== null) return;
      ended = reason;
      side?.leave();
      write(new Socket.CloseEvent(BROWSER_STREAM_CLOSE[reason].code, reason));
      if (tcp.writableLength > MAX_CLOSING_BACKLOG_BYTES) tcp.destroy();
      Deferred.doneUnsafe(finished, Effect.void);
    };
    const socket: StreamSocket = {
      send: (data) => {
        if (ended !== null) return;
        write(data);
        const limit = side?.kind === "owner" ? MAX_OWNER_BACKLOG_BYTES : MAX_VIEWER_BACKLOG_BYTES;
        if (tcp.writableLength > limit) end("silent");
      },
      end,
    };

    // A frame is only handed over once it is complete, so its size is watched here.
    const onBytes = (chunk: Uint8Array) => {
      unreadBytes += chunk.byteLength;
      if (unreadBytes <= (side === null ? MAX_HELLO_BYTES : MAX_FRAME_BYTES)) return;
      end("protocol-error");
      tcp.destroy();
    };
    tcp.on("data", onBytes);

    const sessionProblem = Effect.fnUntraced(function* () {
      for (let attempt = 1; ; attempt += 1) {
        const row = yield* authSessions
          .getById({ sessionId: session.sessionId })
          .pipe(Effect.option);
        if (Option.isSome(row)) {
          if (Option.isNone(row.value) || row.value.value.revokedAt !== null) return "revoked";
          expiresAt = row.value.value.expiresAt.epochMilliseconds;
          return expiresAt <= (yield* Clock.currentTimeMillis) ? "expired" : null;
        }
        // Without an answer nobody stays connected. A new connection checks again.
        if (attempt === SESSION_READ_ATTEMPTS) return "server-stopping";
        yield* Effect.sleep("1 second");
      }
    });
    const threadProblem = Effect.fnUntraced(function* (id: string) {
      const allowed = yield* canOpenThread(id).pipe(Effect.option);
      if (Option.isNone(allowed)) return "server-stopping";
      return allowed.value ? null : "thread-gone";
    });

    const watchSession = Effect.gen(function* () {
      while (isOpen()) {
        const untilExpiry = expiresAt - (yield* Clock.currentTimeMillis);
        yield* Effect.sleep(
          Duration.min(SESSION_CHECK_INTERVAL, Duration.millis(Math.max(untilExpiry, 0))),
        );
        const problem =
          (yield* sessionProblem()) ?? (threadId === null ? null : yield* threadProblem(threadId));
        if (problem !== null) end(problem);
      }
    });

    const heartbeat = Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(LIMITS.helloWithinMs));
      if (side === null) end("silent");
      for (let n = 1; isOpen(); n += 1) {
        if ((yield* Clock.currentTimeMillis) - lastMessageAt >= LIMITS.silentForMs) end("silent");
        side?.ping(n);
        yield* Effect.sleep(Duration.millis(LIMITS.pingEveryMs));
      }
    });

    const join = Effect.fnUntraced(function* (data: string | Uint8Array) {
      const hello = readHello(data);
      if (hello.role === "owner") {
        if (!isOwnApp) return end("not-allowed");
        side = hub.joinOwner(socket, hello.message);
        return;
      }
      if (!canView) return end("not-allowed");
      const problem = yield* threadProblem(hello.message.threadId);
      if (problem !== null) return end(problem);
      // Revoked while the thread was looked up.
      if (ended !== null) return;
      threadId = hello.message.threadId;
      side = hub.joinViewer(socket, hello.message);
      // Cut while it was joining, before `end` knew what to leave.
      if (!isOpen()) side?.leave();
    });

    const receive = Effect.fnUntraced(function* (data: string | Uint8Array) {
      if (ended !== null) return;
      const now = yield* Clock.currentTimeMillis;
      lastMessageAt = now;
      if (side === null) return yield* join(data);
      if (side.kind === "viewer") {
        if (now - countedSince >= 1000) {
          countedSince = now;
          counted = 0;
        }
        counted += 1;
        if (counted > LIMITS.viewerMessagesPerSecond) return end("too-many-messages");
      }
      side.receive(data);
    });
    const read = Effect.gen(function* () {
      while (isOpen()) {
        const batch = yield* pull;
        unreadBytes = 0;
        for (const data of batch) {
          // Whatever went wrong, the cause could name what was typed: it is dropped.
          yield* receive(data).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                if (!cause.reasons.every((reason) => reason._tag === "Interrupt")) {
                  end("protocol-error");
                }
              }),
            ),
          );
        }
      }
    });

    const connection: OpenConnection = {
      sessionId: session.sessionId,
      sessionRemoved: (now) => end(expiresAt <= now ? "expired" : "revoked"),
    };
    open.add(connection);
    yield* Effect.gen(function* () {
      if (!isOwnApp && !canView) return end("not-allowed");
      // After `open.add`: a revoke since the sign-in check is found by one or the other.
      const problem = yield* sessionProblem();
      if (problem !== null) return end(problem);
      yield* Effect.raceAllFirst([read, watchSession, heartbeat, Deferred.await(finished)]);
    }).pipe(
      Effect.ignoreCause,
      Effect.ensuring(
        Effect.gen(function* () {
          open.delete(connection);
          // Only when the server stops: otherwise it has ended or the socket is gone.
          end("server-stopping");
          tcp.off("data", onBytes);
          if (tcp.destroyed) return;
          yield* Effect.callback<void>((resume) => {
            tcp.once("close", () => resume(Effect.void));
          }).pipe(Effect.timeoutOption(CLOSE_HANDSHAKE_LIMIT));
          tcp.destroy();
        }),
      ),
    );
  });

  // @effect-diagnostics-next-line returnEffectInGen:off
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.headers.upgrade?.toLowerCase() !== "websocket") {
      return HttpServerResponse.empty({ status: 426, headers: { upgrade: "websocket" } });
    }
    if (isForeignPage(request, config)) return HttpServerResponse.empty({ status: 403 });
    const session = yield* auth
      .authenticateWebSocketUpgrade(request)
      .pipe(
        Effect.catch((error) =>
          Effect.succeed(EnvironmentAuth.isServerAuthCredentialError(error) ? 401 : 500),
        ),
      );
    if (typeof session === "number") return HttpServerResponse.empty({ status: session });
    yield* connect(request, session);
    return HttpServerResponse.empty();
  }).pipe(
    Effect.scoped,
    // The cause of a failed request names its address, which can hold the ticket.
    Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 500 }))),
    Effect.withTracerEnabled(false),
  );
});

/** Built once, so all connections of the server share one hub. */
export const browserStreamRouteLayer = Layer.unwrap(
  Effect.map(make, (handler) => HttpRouter.add("GET", BROWSER_STREAM_PATH, handler)),
);
