// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  EnvironmentId,
  type AuthEnvironmentScope,
  type OrchestrationEvent,
} from "@cp/contracts";
import { BROWSER_STREAM_LIMITS, encodeBinary, sensitive } from "@cp/shared/browserStream";
import {
  FakeOwner,
  FakeViewer,
  SAMPLE_TAB_ID,
  SAMPLE_TARGETS,
  SAMPLE_THREAD_ID,
  fakeSocketFromWebSocket,
  samplePicture,
  type FakeSocket,
  type FakeViewerOptions,
} from "@cp/shared/testing/browserStream";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http";

import { linkTokenSubject } from "../agentMachines/linkToken.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ObservabilityLive } from "../observability/Layers/Observability.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import { browserStreamRouteLayer, browserStreamUntracedLayer } from "./BrowserStream.ts";
import * as SharedBrowser from "./SharedBrowser.ts";

const OTHER_THREAD_ID = "thread-other";
const NodeWebSocket = NodeSocket.NodeWS.WebSocket;
const environmentId = EnvironmentId.make("environment-test");

type IssueInput = NonNullable<Parameters<SessionStore.SessionStore["Service"]["issue"]>[0]>;

/** The real route, sign-in and database on a loopback port. Only threads are made up. */
const startServer = Effect.fnUntraced(function* (
  options: { readonly mode?: ServerConfig.RuntimeMode; readonly baseDir?: string } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir =
    options.baseDir ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-stream-test-" }));
  const threads = new Set([SAMPLE_THREAD_ID, OTHER_THREAD_ID]);
  const events = yield* PubSub.unbounded<OrchestrationEvent>();
  const state = { failReads: false };

  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      mode: options.mode ?? ("desktop" as const),
      logLevel: "Trace" as const,
      traceMinLevel: "Trace" as const,
    })),
  ).pipe(Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)));
  const routesLayer = Layer.mergeAll(
    browserStreamRouteLayer,
    HttpRouter.add(
      "GET",
      "/ordinary",
      Effect.logWarning("logging is on").pipe(Effect.as(HttpServerResponse.text("ok"))),
    ),
  );
  const layer = HttpRouter.serve(routesLayer.pipe(Layer.provide(SharedBrowser.layer)), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(browserStreamUntracedLayer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
          getThreadShellById: (id) =>
            // Only whether there is one is used.
            Effect.succeed(threads.has(id) ? Option.some({} as never) : Option.none()),
        }),
        Layer.mock(OrchestrationEngine.OrchestrationEngineService)({
          streamDomainEvents: Stream.fromPubSub(events),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId,
            label: "Sample desktop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: {
              repositoryIdentity: true,
              ...((options.mode ?? "desktop") === "desktop" ? { sharedBrowser: true } : {}),
            },
          }),
        }),
        Layer.effect(
          AuthSessions.AuthSessionRepository,
          Effect.map(AuthSessions.make, (repository) => ({
            ...repository,
            getById: (input) =>
              state.failReads
                ? Effect.fail(new PersistenceSqlError({ operation: "test", detail: "made up" }))
                : repository.getById(input),
          })),
        ),
      ),
    ),
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provideMerge(makeSqlitePersistenceLive(path.join(baseDir, "state.sqlite"))),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provideMerge(
      NodeHttpServer.layer(() => NodeHttp.createServer(), {
        port: 0,
        host: "127.0.0.1",
        // Counted on the test clock, which nobody moves while the server stops.
        gracefulShutdownTimeout: 0,
        websocket: { perMessageDeflate: true },
      }),
    ),
    Layer.provide(ObservabilityLive.pipe(Layer.provide(ResourceAttribution.layer))),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(configLayer),
  );
  const serverScope = yield* Scope.make();
  // Without a grace period the HTTP server reports its own stop as an interruption.
  const stop = Effect.exit(Scope.close(serverScope, Exit.void));
  const sockets: InstanceType<typeof NodeWebSocket>[] = [];
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const socket of sockets) socket.terminate();
    }).pipe(Effect.andThen(stop)),
  );
  const context = yield* Layer.buildWithScope(layer, serverScope);
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, context);
  const sessions = yield* run(SessionStore.SessionStore);
  const { address } = yield* run(HttpServer.HttpServer);
  if (!("port" in address)) return yield* Effect.die("no port");
  const host = `127.0.0.1:${address.port}`;

  /** Woken by every message and close, so tests wait for what happens, not for time. */
  const wakers = new Set<() => void>();
  const wake = () => {
    for (const waker of wakers) waker();
  };
  const until = (what: string, condition: () => boolean) =>
    Effect.callback<void>((resume) => {
      const check = () => {
        if (!condition()) return;
        wakers.delete(check);
        resume(Effect.void);
      };
      wakers.add(check);
      check();
      return Effect.sync(() => wakers.delete(check));
    }).pipe(
      Effect.timeoutOrElse({
        duration: "8 seconds",
        orElse: () => Effect.die(new Error(`Never happened: ${what}`)),
      }),
      TestClock.withLive,
    );

  const connect = (headers: Record<string, string>, query = "") => {
    const socket = new NodeWebSocket(`ws://${host}/api/browser-stream${query}`, { headers });
    sockets.push(socket);
    socket.on("error", () => {});
    const end = fakeSocketFromWebSocket(socket as unknown as WebSocket);
    // Runs after the fake's own listener, so the fake is up to date when tests look.
    socket.addEventListener("message", wake);
    socket.addEventListener("close", wake);
    return { socket, end };
  };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const issue = (input: IssueInput = {}) =>
    sessions.issue({
      subject: "one-time-token",
      method: "bearer-access-token",
      scopes: AuthStandardClientScopes,
      ...input,
    });

  const startOwner = Effect.fnUntraced(function* () {
    const session = yield* issue({ subject: "desktop-bootstrap" });
    const { end } = connect(bearer(session.token));
    const owner = new FakeOwner(end);
    yield* until("owner welcome", () => owner.received.length > 0 || owner.closed !== null);
    return { owner, session, end };
  });
  const startViewer = Effect.fnUntraced(function* (
    viewerOptions: FakeViewerOptions = {},
    input: IssueInput = {},
  ) {
    const session = yield* issue(input);
    const { socket, end } = connect(bearer(session.token));
    const viewer = new FakeViewer(end, viewerOptions);
    const other = viewerOptions.threadId === OTHER_THREAD_ID;
    yield* until(
      "viewer ready",
      () =>
        viewer.closed !== null || (other ? viewer.viewerId !== null : viewer.pictures.length > 0),
    );
    return { viewer, session, socket, end };
  });
  /** The HTTP status of a refused upgrade. */
  const refusal = (headers: Record<string, string>, query = "") =>
    Effect.callback<number | undefined>((resume) => {
      const { socket } = connect(headers, query);
      socket.once("unexpected-response", (_request, response) => {
        resume(Effect.succeed(response.statusCode));
      });
      socket.once("open", () => resume(Effect.succeed(101)));
    });

  return {
    baseDir,
    host,
    threads,
    events,
    state,
    sessions,
    stop,
    run,
    until,
    connect,
    bearer,
    issue,
    startOwner,
    startViewer,
    refusal,
  };
});

const left = (owner: FakeOwner, viewer: FakeViewer) =>
  owner.received.some(
    (message) => message.type === "viewer-left" && message.viewerId === viewer.viewerId,
  );
const fromViewer = (owner: FakeOwner, type: string) =>
  owner.received.filter(
    (message) => message.type === "from-viewer" && message.message.type === type,
  );

it.layer(NodeServices.layer)("browser stream route", (it) => {
  describe("who may connect", () => {
    it.effect("refuses missing, broken and revoked sign-ins before opening a socket", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        expect(yield* server.refusal({})).toBe(401);
        expect(yield* server.refusal({}, "?wsTicket=made.up")).toBe(401);
        const { token, sessionId } = yield* server.issue();
        yield* server.sessions.revoke(sessionId);
        expect(yield* server.refusal(server.bearer(token))).toBe(401);
      }),
    );

    it.effect.each([
      ["without terminal:operate", [AuthOrchestrationReadScope, AuthOrchestrationOperateScope], ""],
      ["that may not open threads", [AuthTerminalOperateScope], ""],
      ["of a linked machine", AuthStandardClientScopes, linkTokenSubject("other-machine")],
    ] as ReadonlyArray<readonly [string, ReadonlyArray<AuthEnvironmentScope>, string]>)(
      "refuses a session %s",
      ([, scopes, subject]) =>
        Effect.gen(function* () {
          const server = yield* startServer();
          const { owner } = yield* server.startOwner();
          const { viewer } = yield* server.startViewer(
            {},
            { scopes, ...(subject ? { subject } : {}) },
          );
          expect(viewer.closed).toBe("not-allowed");
          expect(viewer.received).toEqual([]);
          expect(owner.received.map((message) => message.type)).toEqual(["welcome"]);
        }),
    );

    it.effect(
      "only this machine's own app may be the owner, and only a desktop server has a stream",
      () =>
        Effect.gen(function* () {
          const desktop = yield* startServer();
          const phone = yield* desktop.issue();
          const impostor = new FakeOwner(desktop.connect(desktop.bearer(phone.token)).end);
          yield* desktop.until("impostor closed", () => impostor.closed !== null);
          expect(impostor.closed).toBe("not-allowed");

          const web = yield* startServer({ mode: "web" });
          const { owner } = yield* web.startOwner();
          expect(owner.closed).toBe("not-allowed");
          const viewer = new FakeViewer(web.connect(web.bearer((yield* web.issue()).token)).end);
          yield* web.until("viewer closed", () => viewer.closed !== null);
          expect(viewer.closed).toBe("not-allowed");
        }),
    );

    it.effect("a ticket works, and a cookie only from the server's own page", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* server.startOwner();
        const session = yield* server.issue();
        const ticket = yield* server.sessions.issueWebSocketToken(session.sessionId);
        const { end } = server.connect({}, `?wsTicket=${encodeURIComponent(ticket.token)}`);
        const viewer = new FakeViewer(end);
        yield* server.until("ticket viewer", () => viewer.pictures.length > 0);

        const browser = yield* server.issue({ method: "browser-session-cookie" });
        const cookie = `${server.sessions.cookieName}=${browser.token}`;
        const own = { cookie, origin: `http://${server.host}` };
        expect(yield* server.refusal(own)).toBe(101);
        // Another port of this machine shares the cookie.
        expect(yield* server.refusal({ cookie, origin: "http://127.0.0.1:3000" })).toBe(403);
        expect(yield* server.refusal({ cookie, origin: "null" })).toBe(403);
      }),
    );

    it.effect("a viewer needs a thread it can open, and loses it when it is gone", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const unknown = yield* server.startViewer({ threadId: "thread-unknown" });
        expect(unknown.viewer.closed).toBe("thread-gone");
        expect(owner.received.some((message) => message.type === "viewer-joined")).toBe(false);

        const { viewer } = yield* server.startViewer();
        const other = yield* server.startViewer({ threadId: OTHER_THREAD_ID });
        server.threads.delete(SAMPLE_THREAD_ID);
        yield* PubSub.publish(server.events, {
          type: "thread.deleted",
          aggregateId: SAMPLE_THREAD_ID,
        } as unknown as OrchestrationEvent);
        yield* server.until("thread gone", () => viewer.closed !== null && left(owner, viewer));
        expect(viewer.closed).toBe("thread-gone");
        expect(other.viewer.closed).toBeNull();
      }),
    );

    it.effect("says when there is no owner, a version does not fit, or a thread is full", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        expect((yield* server.startViewer()).viewer.closed).toBe("owner-gone");
        yield* server.startOwner();
        const versions = { min: 90, max: 91 };
        expect((yield* server.startViewer({ versions })).viewer.closed).toBe("server-too-old");
        for (let count = 0; count < BROWSER_STREAM_LIMITS.viewers; count += 1) {
          expect((yield* server.startViewer()).viewer.closed).toBeNull();
        }
        expect((yield* server.startViewer()).viewer.closed).toBe("too-many-viewers");
        expect((yield* server.startViewer({ threadId: OTHER_THREAD_ID })).viewer.closed).toBeNull();
      }),
    );
  });

  describe("cutoff", () => {
    it.effect("a revoke closes an open stream at once, and only that one", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const revoked = yield* server.startViewer();
        const kept = yield* server.startViewer();
        // The test clock never moves, so no timer can be what closes it.
        yield* server.sessions.revoke(revoked.session.sessionId);
        yield* server.until("revoked", () => revoked.viewer.closed !== null);
        expect(revoked.viewer.closed).toBe("revoked");
        yield* server.until("owner told", () => left(owner, revoked.viewer));
        expect(kept.viewer.closed).toBeNull();
      }),
    );

    it.effect("a revoke by another process closes it within a minute", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* server.startOwner();
        const { viewer, session } = yield* server.startViewer();
        // A second store on the same database: this server gets no event from it.
        const elsewhere = yield* server.run(SessionStore.make);
        expect(yield* elsewhere.revoke(session.sessionId)).toBe(true);
        yield* TestClock.adjust("1 minute");
        yield* server.until("revoked", () => viewer.closed !== null);
        expect(viewer.closed).toBe("revoked");
      }),
    );

    it.effect("a stream ends when its sign-in expires", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* server.startOwner();
        const { viewer } = yield* server.startViewer({}, { ttl: Duration.seconds(20) });
        yield* TestClock.adjust("19 seconds");
        expect(viewer.closed).toBeNull();
        yield* TestClock.adjust("1 second");
        yield* server.until("expired", () => viewer.closed !== null);
        expect(viewer.closed).toBe("expired");
      }),
    );

    it.effect("revoking the owner's session stops everything", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner, session } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer();
        yield* server.sessions.revoke(session.sessionId);
        yield* server.until("both", () => owner.closed !== null && viewer.closed !== null);
        expect([owner.closed, viewer.closed]).toEqual(["revoked", "owner-gone"]);
      }),
    );

    it.effect("tells everyone when the server stops, so they reconnect", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer();
        yield* server.stop;
        yield* server.until("both", () => owner.closed !== null && viewer.closed !== null);
        expect([owner.closed, viewer.closed]).toContain("server-stopping");
      }),
    );

    it.effect("nobody stays connected when sessions cannot be checked", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer();
        server.state.failReads = true;
        yield* TestClock.adjust("40 seconds");
        yield* server.until("closed", () => owner.closed !== null && viewer.closed !== null);
        // Whichever is checked first: an owner that leaves takes its viewers along.
        expect([owner.closed, viewer.closed]).toContain("server-stopping");
      }),
    );

    it.effect("closes a socket that never says hello, and one that goes silent", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* server.startOwner();
        const { token } = yield* server.issue();
        let quiet: number | null = null;
        const { socket } = server.connect(server.bearer(token));
        socket.on("close", (code) => {
          quiet = code;
        });
        yield* Effect.callback<void>((resume) => {
          socket.once("open", () => resume(Effect.void));
        });
        const { viewer, end } = yield* server.startViewer();
        end.onMessage = () => {};
        for (let step = 0; step < 6; step += 1) yield* TestClock.adjust("10 seconds");
        yield* server.until("both", () => quiet !== null && viewer.closed !== null);
        expect(quiet).toBe(4407);
        expect(viewer.closed).toBe("silent");
      }),
    );
  });

  describe("routing", () => {
    it.effect("signs in to a page and keeps threads and viewers apart", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer({ label: "Laptop" });
        const second = yield* server.startViewer({ label: "Phone" });
        const other = yield* server.startViewer({ threadId: OTHER_THREAD_ID });
        viewer.click(SAMPLE_TARGETS.email);
        yield* server.until(
          "focus and control",
          () =>
            second.viewer.latest("focus")?.field === "email" &&
            viewer.latest("control")?.controller.kind === "viewer",
        );
        expect(viewer.latest("control")?.controller).toMatchObject({
          viewerId: viewer.viewerId,
          label: "Laptop",
        });
        viewer.send({ type: "copy", requestId: "copy-1", tabId: SAMPLE_TAB_ID, cut: false });
        yield* server.until("clipboard", () => viewer.latest("clipboard") !== undefined);
        expect(second.viewer.latest("clipboard")).toBeUndefined();
        expect(other.viewer.received.map((message) => message.type)).toEqual(["welcome"]);
        expect(other.viewer.pictures).toEqual([]);
        // A message for a viewer of another thread goes nowhere.
        owner.send(
          { type: "clipboard", requestId: "wrong", text: sensitive("x") },
          other.viewer.viewerId,
        );
        viewer.send({ type: "ping", n: 7 });
        owner.send({ type: "cursor", tabId: SAMPLE_TAB_ID, cursor: "text" });
        yield* server.until(
          "cursor and pong",
          () => viewer.latest("cursor") !== undefined && viewer.latest("pong") !== undefined,
        );
        expect(other.viewer.latest("clipboard")).toBeUndefined();
        expect(viewer.latest("pong")).toEqual({ type: "pong", n: 7 });
      }),
    );

    it.effect("a viewer that cannot keep up gets the newest picture and slows nobody", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const slow = yield* server.startViewer({ acknowledge: false });
        const fast = yield* server.startViewer();
        const acknowledged = () =>
          owner.received.filter((message) => message.type === "picture-ack").length;
        for (let count = 0; count < 30; count += 1) {
          const before = acknowledged();
          owner.show();
          yield* server.until("next acknowledged", () => acknowledged() > before);
        }
        // One picture for each viewer that joined, then the 30.
        const newest = 32;
        yield* server.until(
          "newest shown",
          () => fast.viewer.pictures.at(-1)?.seq === newest && slow.viewer.pictures.length === 2,
        );
        expect(slow.viewer.pictures).toHaveLength(BROWSER_STREAM_LIMITS.picturesInFlight);
        slow.viewer.acknowledge(slow.viewer.pictures[0]!.seq);
        yield* server.until("caught up", () => slow.viewer.pictures.length === 3);
        expect(slow.viewer.pictures.at(-1)!.seq).toBe(newest);
      }),
    );

    it.effect("a lone slow viewer holds the owner back, and leaving lets it go on", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer({ acknowledge: false });
        const acknowledged = () =>
          owner.received.flatMap((message) =>
            message.type === "picture-ack" ? [message.seq] : [],
          );
        for (let count = 0; count < 5; count += 1) owner.show();
        yield* server.until("two pictures", () => viewer.pictures.length === 2);
        viewer.send({ type: "ping", n: 1 });
        yield* server.until("pong", () => viewer.latest("pong") !== undefined);
        expect(acknowledged()).toEqual([1]);
        viewer.close();
        yield* server.until("released", () => left(owner, viewer) && acknowledged().includes(2));
      }),
    );

    it.effect("cuts a viewer whose network takes nothing, and the owner goes on", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const stuck = yield* server.startViewer();
        const fine = yield* server.startViewer({ threadId: OTHER_THREAD_ID });
        stuck.socket.pause();
        const text = sensitive("a".repeat(BROWSER_STREAM_LIMITS.pasteLength));
        for (let count = 0; count < 120; count += 1) {
          owner.send({ type: "clipboard", requestId: `copy-${count}`, text });
        }
        yield* server.until("cut", () => left(owner, stuck.viewer));
        expect(owner.closed).toBeNull();
        expect(fine.viewer.closed).toBeNull();
      }),
    );

    it.effect("an owner that restarts takes over, and viewers have to join again", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const first = yield* server.startOwner();
        const before = yield* server.startViewer();
        const second = yield* server.startOwner();
        yield* server.until(
          "replaced",
          () => first.owner.closed !== null && before.viewer.closed !== null,
        );
        expect([first.owner.closed, before.viewer.closed]).toEqual([
          "owner-replaced",
          "owner-gone",
        ]);
        const after = yield* server.startViewer();
        expect(after.viewer.pictures.length).toBeGreaterThan(0);
        expect(second.owner.received.some((message) => message.type === "viewer-left")).toBe(false);

        second.owner.close();
        yield* server.until("owner gone", () => after.viewer.closed !== null);
        expect(after.viewer.closed).toBe("owner-gone");
        yield* server.startOwner();
        expect((yield* server.startViewer()).viewer.closed).toBeNull();
      }),
    );
  });

  describe("files", () => {
    it.effect("passes uploads and downloads through whole", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer } = yield* server.startViewer();
        const second = yield* server.startViewer();
        const file = new Uint8Array(3_000_001).map((_, index) => index % 251);
        const uploaded = viewer.upload("prompt-1", "boat.bin", file);
        yield* server.until("upload", () => owner.uploads.has(uploaded));
        expect(Buffer.compare(owner.uploads.get(uploaded)!.reveal(), file)).toBe(0);

        const offered = owner.offerDownload("harbor.bin", file);
        yield* server.until("offer", () => viewer.latest("download") !== undefined);
        viewer.send({ type: "download-accept", transferId: offered });
        yield* server.until("download", () => viewer.downloads.has(offered));
        expect(Buffer.compare(viewer.downloads.get(offered)!.reveal(), file)).toBe(0);
        expect(second.viewer.downloads.size).toBe(0);
      }),
    );

    it.effect("refuses more than was announced, too many files, and unknown downloads", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const start = (viewer: FakeViewer, transferId: string, size: number) =>
          viewer.send({
            type: "upload-start",
            transferId,
            promptId: "prompt-1",
            name: sensitive("boat.bin"),
            mime: "",
            size,
          });
        const many = yield* server.startViewer();
        for (let count = 0; count <= BROWSER_STREAM_LIMITS.filesPerPrompt; count += 1) {
          start(many.viewer, `file-${count}`, 5);
        }
        many.viewer.send({ type: "download-accept", transferId: "never-offered" });
        const refused = () =>
          many.viewer.received.flatMap((message) =>
            message.type === "transfer-cancel" ? [[message.transferId, message.reason]] : [],
          );
        yield* server.until("both refused", () => refused().length === 2);
        expect(refused()).toEqual([
          ["file-10", "too-many"],
          ["never-offered", "failed"],
        ]);
        expect(fromViewer(owner, "upload-start")).toHaveLength(10);
        expect(fromViewer(owner, "download-accept")).toHaveLength(0);

        const big = yield* server.startViewer();
        start(big.viewer, "file-1", 5);
        big.end.send(
          encodeBinary({
            details: {
              type: "file-chunk",
              transferId: "file-1",
              viewerId: null,
              offset: 0,
              last: true,
            },
            bytes: sensitive(new Uint8Array(6)),
          }),
        );
        yield* server.until("closed", () => big.viewer.closed !== null);
        expect(big.viewer.closed).toBe("protocol-error");
      }),
    );
  });

  describe("broken and hostile input", () => {
    const frames: ReadonlyArray<readonly [string, (end: FakeSocket) => void]> = [
      ["text that is not JSON", (end) => end.send("{")],
      ["an unknown message", (end) => end.send('{"type":"become-owner"}')],
      ["an unknown field", (end) => end.send('{"type":"ping","n":1,"threadId":"thread-other"}')],
      ["a second hello", (end) => new FakeViewer({ ...end })],
      ["random bytes", (end) => end.send(new Uint8Array(100))],
      ["a picture", (end) => end.send(encodeBinary(samplePicture("signIn", { seq: 1, view: 1 })))],
      [
        "a piece in someone else's name",
        (end) =>
          end.send(
            encodeBinary({
              details: {
                type: "file-chunk",
                transferId: "file-1",
                viewerId: "viewer-1",
                offset: 0,
                last: true,
              },
              bytes: sensitive(new Uint8Array(1)),
            }),
          ),
      ],
    ];
    it.effect.each(frames)("closes a viewer that sends %s, and nobody else", ([, send]) =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer, end } = yield* server.startViewer();
        const other = yield* server.startViewer();
        send(end);
        yield* server.until("told", () => left(owner, viewer));
        yield* server.until("closed", () => viewer.closed !== null);
        expect(viewer.closed).toBe("protocol-error");
        expect([owner.closed, other.viewer.closed]).toEqual([null, null]);
      }),
    );

    it.effect("stops reading a huge frame before it is complete", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const { owner } = yield* server.startOwner();
        const { viewer, socket } = yield* server.startViewer();
        // One frame in parts, never finished: only a check while reading can stop it.
        const part = "a".repeat(1024 * 1024);
        for (let count = 0; count < 14; count += 1) socket.send(part, { fin: false });
        yield* server.until("told", () => left(owner, viewer));
        expect(owner.closed).toBeNull();

        const { token } = yield* server.issue();
        const early = server.connect(server.bearer(token));
        early.socket.on("open", () => early.socket.send(part, { fin: false }));
        yield* server.until("early closed", () => early.socket.readyState === 3);
      }),
    );

    it.effect("closes a viewer that floods, and an owner that breaks the format", () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const first = yield* server.startOwner();
        const { viewer } = yield* server.startViewer();
        const other = yield* server.startViewer();
        for (let n = 0; n <= BROWSER_STREAM_LIMITS.viewerMessagesPerSecond; n += 1) {
          viewer.send({ type: "ping", n });
        }
        yield* server.until("flood closed", () => viewer.closed !== null);
        expect(viewer.closed).toBe("too-many-messages");
        expect(first.owner.closed).toBeNull();

        first.end.send("{");
        yield* server.until("owner closed", () => other.viewer.closed !== null);
        yield* server.until("owner told", () => first.owner.closed !== null);
        expect([first.owner.closed, other.viewer.closed]).toEqual(["protocol-error", "owner-gone"]);
      }),
    );
  });

  it.effect("typed, pasted and password text reaches no log, trace, database or file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-stream-marker-" });
      const marker = "marker-7f3a-made-up-secret";
      const printed: string[] = [];
      const print = (...parts: ReadonlyArray<unknown>) => {
        printed.push(parts.map(String).join(" "));
      };
      // The logger, and what goes around it, such as a stray console.log.
      const consoleMethods = ["log", "info", "debug", "warn", "error", "trace", "dir"] as const;
      const originalConsole = { ...globalThis.console };
      const originals = [process.stdout.write, process.stderr.write] as const;
      const capture = (chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      };

      const ticket = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              for (const method of consoleMethods) globalThis.console[method] = print;
              process.stdout.write = capture as typeof process.stdout.write;
              process.stderr.write = capture as typeof process.stderr.write;
            }),
            () =>
              Effect.sync(() => {
                Object.assign(globalThis.console, originalConsole);
                [process.stdout.write, process.stderr.write] = originals;
              }),
          );
          const server = yield* startServer({ baseDir });
          const { owner } = yield* server.startOwner();
          const session = yield* server.issue();
          const issued = yield* server.sessions.issueWebSocketToken(session.sessionId);
          const query = `?wsTicket=${encodeURIComponent(issued.token)}`;
          const { end } = server.connect({}, query);
          const viewer = new FakeViewer(end);
          yield* server.until("viewer", () => viewer.pictures.length > 0);
          viewer.click(SAMPLE_TARGETS.password);
          const input = (event: Parameters<typeof viewer.send>[0] & { type: "input" }) =>
            viewer.send(event);
          const text = sensitive(marker);
          const tabId = SAMPLE_TAB_ID;
          input({ type: "input", tabId, event: { kind: "text", text, replaceBefore: 0 } });
          input({ type: "input", tabId, event: { kind: "paste", text } });
          const promptId = owner.ask({ kind: "site-login", realm: "Boats", proxy: false });
          viewer.send({
            type: "prompt-answer",
            promptId,
            answer: { kind: "site-login", user: text, password: text },
          });
          owner.send({ type: "clipboard", requestId: "copy-1", text });
          const uploaded = viewer.upload(promptId, `${marker}.txt`, Buffer.from(marker));
          yield* server.until(
            "all delivered",
            () => owner.answers.has(promptId) && owner.uploads.has(uploaded),
          );
          const answer = owner.answers.get(promptId);
          expect(answer?.kind === "site-login" && answer.password.reveal()).toBe(marker);
          yield* server.until("copied", () => viewer.latest("clipboard") !== undefined);
          // Refused messages are where text would most likely end up in an error.
          end.send(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({ type: "input", tabId, event: { kind: "paste", text: 1, marker } }),
          );
          yield* server.until("closed", () => viewer.closed !== null);
          const broken = server.connect({}, query);
          broken.socket.on("open", () => broken.socket.send(`{"type":"${marker}`));
          yield* server.until("refused", () => broken.socket.readyState === 3);
          // Not an upgrade, and a normal request to prove that tracing is on.
          const get = (address: string) =>
            // @effect-diagnostics-next-line globalFetchInEffect:off
            Effect.promise(() => fetch(`http://${server.host}${address}`));
          expect((yield* get(`/api/browser-stream${query}`)).status).toBe(426);
          expect((yield* get("/ordinary?kept=1")).status).toBe(200);
          return issued.token;
        }),
      );

      const files = (yield* fileSystem.readDirectory(baseDir, { recursive: true })).map((name) =>
        path.join(baseDir, name),
      );
      const contents = new Map<string, string>([["printed", printed.join("\n")]]);
      for (const file of files) {
        if ((yield* fileSystem.stat(file)).type !== "File") continue;
        contents.set(file, Buffer.from(yield* fileSystem.readFile(file)).toString("latin1"));
      }
      const all = [...contents.values()].join("\n");
      expect([...contents.keys()].some((name) => name.endsWith("state.sqlite"))).toBe(true);
      expect(all.includes("auth_sessions")).toBe(true);
      expect(all.includes("kept=1")).toBe(true);
      expect(all.includes("logging is on")).toBe(true);
      for (const [name, text] of contents) {
        // Booleans, so a failure does not print the contents.
        expect(text.includes(marker), `${name} holds the marker`).toBe(false);
        expect(text.includes(ticket), `${name} holds the ticket`).toBe(false);
        expect(text.includes("browser-stream"), `${name} names the route`).toBe(false);
        expect(text.includes("WebSocketUpgrade"), `${name} traces its sign-in`).toBe(false);
      }
    }),
  );
});
