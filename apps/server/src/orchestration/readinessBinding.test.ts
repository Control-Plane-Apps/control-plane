// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - One test needs a real Node server and a client that hangs up.
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AgentAdmission } from "../agentMachines/admission.ts";
import {
  AuthSessionId,
  EnvironmentHttpApi,
  EnvironmentId,
  LOOKS_UP_START_HEADER,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
} from "@cp/contracts";
import { HostProcessEnvironment, HostProcessHomeDirectory } from "@cp/shared/hostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpPlatform,
  HttpServer,
  Etag,
} from "effect/unstable/http";
import * as HttpApi from "effect/unstable/httpapi/HttpApi";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { fetchPeerReadiness } from "../agentMachines/AgentMachineClient.ts";
import { linkTokenSubject, UNTAGGED_LINK_SUBJECT } from "../agentMachines/linkToken.ts";
import { peerProject } from "../agentMachines/testFixtures.ts";
import {
  EnvironmentAuth,
  ServerAuthInvalidCredentialError,
  type AuthenticatedSession,
} from "../auth/EnvironmentAuth.ts";
import { environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { Reach, unlinkedReach } from "../reach/Reach.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

class PeerApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.orchestration) {}

const makePeer = (
  options: {
    readonly admit?: () => { reason: string } | { offer: never } | null;
    readonly existing?: ReadonlySet<string>;
    readonly beforeCommit?: (command: { readonly type: string }) => Effect.Effect<void>;
    readonly database?: Layer.Layer<SqlClient.SqlClient>;
  } = {},
) =>
  Effect.gen(function* () {
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const linked: AuthenticatedSession = {
      sessionId: AuthSessionId.make("fixture"),
      method: "bearer-access-token",
      scopes: ["orchestration:read", "orchestration:operate"],
      subject: linkTokenSubject("home-a"),
    };
    let principal: AuthenticatedSession | null = linked;
    const homes = new Set(["home-a"]);
    const commands: unknown[] = [];
    const inspections: unknown[] = [];
    const options_beforeCommit = (command: { readonly type: string }) =>
      options.beforeCommit?.(command) ?? Effect.void;
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      installed: true,
      enabled: true,
      status: "ready",
      version: "1.0.0",
      auth: { status: "authenticated" },
      checkedAt: peerProject.createdAt,
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const routes = HttpApiBuilder.layer(PeerApi).pipe(
      Layer.provide(orchestrationHttpApiLayer),
      Layer.provide(
        Layer.succeed(Reach, {
          ...unlinkedReach,
          machines: Effect.sync(() => Array.from(homes, (id) => ({ id, label: id }))),
        }),
      ),
      Layer.provide(environmentAuthenticatedAuthLayer),
      Layer.provide(
        Layer.mock(EnvironmentAuth)({
          authenticateHttpRequest: () =>
            principal
              ? Effect.succeed(principal)
              : Effect.fail(new ServerAuthInvalidCredentialError({})),
        }),
      ),
      Layer.provide(
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command, options) =>
            options_beforeCommit(command).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  commands.push({ command, options });
                  return { sequence: commands.length };
                }),
              ),
            ),
        }),
      ),
      Layer.provide(Layer.mock(ProjectCloneTracker)({ get: () => Effect.succeed(null) })),
      Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([provider]) })),
      Layer.provide(
        Layer.mock(AgentAdmission)({
          environmentId: EnvironmentId.make("peer"),
          inspect: (project) =>
            Effect.sync(() => {
              inspections.push({ project });
              return options.admit?.() ?? { reason: "capacity controller unavailable" };
            }),
        }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver)({})),
      Layer.provide(
        Layer.mock(ProjectionSnapshotQuery)({
          getProjectShellById: () =>
            Effect.succeed(Option.some({ ...peerProject, workspaceRoot: root })),
          getThreadShellById: (threadId) =>
            Effect.succeed(
              options.existing?.has(threadId)
                ? Option.some({ id: threadId } as never)
                : Option.none(),
            ),
        }),
      ),
      Layer.provide(options.database ?? SqlitePersistenceMemory),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provideMerge(ServerConfig.layerTest(root, root)),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provideMerge(NodeServices.layer),
      Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
      Layer.provide(Layer.succeed(HostProcessHomeDirectory, root)),
    );
    const web = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    return {
      web,
      routes,
      services: Layer.mergeAll(WorkspacePaths.layer, ServerConfig.layerTest(root, root)).pipe(
        Layer.provide(NodeServices.layer),
      ),
      homes,
      inspections,
      linked,
      commands,
      setPrincipal: (next: AuthenticatedSession | null) => {
        principal = next;
      },
    };
  });

it.effect(
  "preserves linked creation identity and guards first turns on the actual HTTP routes",
  () =>
    Effect.gen(function* () {
      const { web, linked, commands, setPrincipal } = yield* makePeer();
      const post = (route: string, payload: unknown) =>
        Effect.promise(
          async () =>
            (
              await web.handler(
                new Request("http://localhost/api/orchestration/" + route, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: encodeJson(payload),
                }),
              )
            ).status,
        );
      const createdAt = "2026-12-18T03:40:46.423Z";
      const create = {
        type: "thread.create",
        commandId: "cp-agent-create:caller:request",
        threadId: "synthetic",
        projectId: peerProject.id,
        title: "test",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
      };
      const turn = {
        type: "thread.turn.start",
        commandId: "cp-agent-start:caller:request",
        threadId: create.threadId,
        message: {
          messageId: "cp-agent-message:caller:request",
          role: "user",
          text: "test",
          attachments: [],
        },
        runtimeMode: create.runtimeMode,
        interactionMode: create.interactionMode,
        createdAt,
      };
      const estimate = { workload: "test", bytes: 4096, millicores: 100 };
      const manager = { machineId: "home-a", projectId: "home-project", creatorThreadId: "caller" };
      expect(yield* post("dispatch", create)).toBe(200);
      expect(commands[0]).toMatchObject({ command: { createdAt } });
      expect(yield* post("agent-start", turn)).toBe(200);
      expect(yield* post("estimated-agent-start", { command: turn, estimate })).toBe(200);
      expect(commands[1]).toMatchObject({ options: { linkedStartHomeId: "home-a" } });
      expect(commands[2]).toMatchObject({
        options: { agentEstimate: estimate, linkedStartHomeId: "home-a" },
      });
      expect(yield* post("remote-manager-create", { command: create, manager })).toBe(200);
      expect(commands[3]).toMatchObject({
        command: { createdAt },
        options: { remoteManager: manager },
      });
      const invalid = { ...turn, message: { ...turn.message, messageId: "ordinary" } };
      for (const [route, payload] of [
        ["agent-start", invalid],
        ["estimated-agent-start", { command: invalid, estimate }],
        ["handoff-dispatch", create],
        ["agent-lifecycle", create],
        ["remote-manager-create", { command: create, manager: { ...manager, machineId: "other" } }],
      ] as const) {
        expect(yield* post(route, payload)).toBe(400);
      }
      expect(commands).toHaveLength(4);
      for (const subject of [UNTAGGED_LINK_SUBJECT, "ordinary"]) {
        setPrincipal({ ...linked, subject });
        expect(yield* post("dispatch", create)).toBe(200);
        expect(commands.at(-1)).not.toMatchObject({ command: { createdAt } });
        expect(
          yield* post("estimated-agent-start", {
            command: turn,
            estimate,
            linkedStartHomeId: "home-a",
          }),
        ).toBe(200);
        expect(commands.at(-1)).not.toHaveProperty("options.linkedStartHomeId");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "returns only the current authenticated machine binding through the readiness client",
  () =>
    Effect.gen(function* () {
      const { web, homes, linked, setPrincipal } = yield* makePeer();
      const client = HttpClient.make((request, url) =>
        Effect.promise(async () => {
          url.searchParams.set("boundHomeEnvironmentId", "untrusted");
          const response = await web.handler(new Request(url, { headers: request.headers }));
          if (response.ok) expect(response.headers.get("cache-control")).toBe("no-store");
          return HttpClientResponse.fromWeb(request, response);
        }),
      );
      const probe = fetchPeerReadiness(
        "http://localhost",
        "fixture",
        peerProject.id,
        "synthetic",
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(yield* probe).toMatchObject({
        boundHomeEnvironmentId: "home-a",
        capacityReason: "capacity controller unavailable",
      });
      const modelOnly = yield* fetchPeerReadiness(
        "http://localhost",
        "fixture",
        peerProject.id,
        "synthetic",
        "fixture-model",
        undefined,
        "model",
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(modelOnly.boundHomeEnvironmentId).toBe("home-a");
      expect(modelOnly).not.toHaveProperty("capacityReason");
      expect(modelOnly).not.toHaveProperty("capacity");
      const insufficient: Partial<AuthenticatedSession>[] = [
        { subject: UNTAGGED_LINK_SUBJECT },
        { subject: "ordinary" },
        { subject: linkTokenSubject("bad holder") },
        { method: "browser-session-cookie" },
        { method: "dpop-access-token" },
        { scopes: ["orchestration:operate"] },
        { scopes: [...linked.scopes, "access:write"] },
      ];
      for (const change of insufficient) {
        setPrincipal({ ...linked, ...change });
        expect(yield* probe).not.toHaveProperty("boundHomeEnvironmentId");
      }
      setPrincipal({ ...linked, scopes: ["orchestration:read"] });
      expect((yield* Effect.flip(probe)).kind).toBe("unauthorized");
      setPrincipal(null);
      expect((yield* Effect.flip(probe)).kind).toBe("unauthorized");
      setPrincipal({ ...linked, subject: linkTokenSubject("home-b") });
      // A route to home-a cannot serve a manager assigned by home-b.
      expect(yield* probe).not.toHaveProperty("boundHomeEnvironmentId");
      homes.add("home-b");
      expect((yield* probe).boundHomeEnvironmentId).toBe("home-b");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("decodes an older peer without deriving a binding from its capacity descriptor", () => {
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          checkout: true,
          gh: false,
          provider: true,
          sentry: false,
          readReplica: false,
          eas: false,
          vercel: false,
          posthog: false,
          mcp: false,
          capacity: {
            environmentId: "destination",
            expiresAt: 123,
            headroom: 1,
            machine: "home-a",
          },
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const result = yield* fetchPeerReadiness(
      "http://localhost",
      "fixture",
      peerProject.id,
      "synthetic",
    );
    expect(result.capacity?.environmentId).toBe("destination");
    expect(result).not.toHaveProperty("boundHomeEnvironmentId");
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
});

it.effect("checks live capacity on every readiness probe without passing the estimate", () =>
  Effect.gen(function* () {
    const { web, linked, setPrincipal, inspections } = yield* makePeer();
    const client = HttpClient.make((request, url) =>
      Effect.promise(async () => {
        url.searchParams.set("homeId", "untrusted");
        return HttpClientResponse.fromWeb(
          request,
          await web.handler(new Request(url, { headers: request.headers })),
        );
      }),
    );
    const estimate = { workload: "suite", bytes: 3000, millicores: 750 };
    const requestId = "cp-agent-message:manager:cp-manager-phase:large";
    const probe = (model: string) =>
      fetchPeerReadiness(
        "http://localhost",
        "fixture",
        peerProject.id,
        "codex",
        model,
        estimate,
        undefined,
        requestId,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client));
    yield* probe("gpt-5.4");
    yield* probe("missing-model");
    setPrincipal({ ...linked, subject: UNTAGGED_LINK_SUBJECT });
    yield* probe("gpt-5.4");
    expect(inspections).toEqual([
      { project: peerProject.id },
      { project: peerProject.id },
      { project: peerProject.id },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("launches a create and its first turn on one check, serialized per machine", () =>
  Effect.gen(function* () {
    let refusal: string | null = "Not enough memory on Office-1";
    const existing = new Set<string>();
    let blockFirst: Deferred.Deferred<void> | null = null;
    const { web, linked, commands, inspections, setPrincipal } = yield* makePeer({
      admit: () => (refusal === null ? ({ offer: {} } as never) : { reason: refusal }),
      existing,
      beforeCommit: (command) =>
        command.type === "thread.turn.start" && blockFirst
          ? Deferred.await(blockFirst)
          : Effect.void,
    });
    const post = (payload: unknown) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request("http://localhost/api/orchestration/admitted-agent-launch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeJson(payload),
          }),
        );
        return { status: response.status, body: (await response.json()) as unknown };
      });
    const launchFor = (id: string) => {
      const create = {
        type: "thread.create",
        commandId: `cp-agent-create:caller:${id}`,
        threadId: id,
        projectId: peerProject.id,
        title: "test",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: "2026-12-18T03:40:46.423Z",
      };
      const turn = {
        type: "thread.turn.start",
        commandId: `cp-agent-start:caller:${id}`,
        threadId: id,
        message: {
          messageId: `cp-agent-message:caller:${id}`,
          role: "user",
          text: "test",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: create.createdAt,
      };
      return { create, turn };
    };
    const first = launchFor("one");
    // A refusal answers with the create's ids and commits nothing.
    expect(yield* post(first)).toMatchObject({
      status: 409,
      body: {
        _tag: "EnvironmentCapacityDeferredError",
        commandId: first.create.commandId,
        threadId: first.create.threadId,
        detail: refusal,
      },
    });
    expect(commands).toHaveLength(0);
    expect(inspections).toHaveLength(1);

    // Room again: one check, then the create and the first turn, which the
    // engine starts on that same reading.
    refusal = null;
    expect((yield* post(first)).status).toBe(200);
    expect(inspections).toHaveLength(2);
    expect(commands).toEqual([
      expect.objectContaining({ command: expect.objectContaining({ type: "thread.create" }) }),
      expect.objectContaining({
        command: expect.objectContaining({ type: "thread.turn.start" }),
        options: expect.objectContaining({ launchMeasured: true, linkedStartHomeId: "home-a" }),
      }),
    ]);

    // A retry after the create landed replays it and leaves the first turn to
    // the ordinary independent check.
    existing.add(first.create.threadId);
    expect((yield* post(first)).status).toBe(200);
    expect(inspections).toHaveLength(2);
    expect(commands.at(-1)).not.toHaveProperty("options.launchMeasured");

    // Two homes at once: the second check reads only after the first launch committed.
    blockFirst = yield* Deferred.make<void>();
    const gate = blockFirst;
    const a = yield* post(launchFor("two")).pipe(Effect.forkChild);
    yield* Effect.sleep("20 millis");
    const b = yield* post(launchFor("three")).pipe(Effect.forkChild);
    yield* Effect.sleep("20 millis");
    expect(inspections).toHaveLength(3);
    blockFirst = null;
    yield* Deferred.succeed(gate, undefined);
    expect((yield* Fiber.join(a)).status).toBe(200);
    expect((yield* Fiber.join(b)).status).toBe(200);
    expect(inspections).toHaveLength(4);
    const order = commands
      .slice(-4)
      .map((entry) => (entry as { command: { threadId: string; type: string } }).command);
    expect(order.map((c) => `${c.threadId}:${c.type}`)).toEqual([
      "two:thread.create",
      "two:thread.turn.start",
      "three:thread.create",
      "three:thread.turn.start",
    ]);

    // Only a linked home's agent create with its own first turn.
    setPrincipal({ ...linked, subject: "ordinary" });
    expect((yield* post(launchFor("four"))).status).toBe(400);
    setPrincipal(linked);
    const mismatched = launchFor("five");
    expect(
      (yield* post({ ...mismatched, turn: { ...mismatched.turn, threadId: "other" } })).status,
    ).toBe(400);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps a turn start of an older linked home unanswered until its answer goes out", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePersistenceMemory);
    const sql = Context.get(database, SqlClient.SqlClient);
    const reached = yield* Deferred.make<void>();
    const hungUp = yield* Deferred.make<void>();
    const { routes, services, commands, linked, setPrincipal } = yield* makePeer({
      database: Layer.succeedContext(database),
      beforeCommit: (command) =>
        Effect.gen(function* () {
          const { threadId, message } = command as unknown as {
            threadId: string;
            message: { messageId: string };
          };
          yield* sql`INSERT INTO waiting_turn_starts (thread_id, message_id, sequence, position,
              last_sequence, accepted_at, unanswered)
            VALUES (${threadId}, ${message.messageId}, 1, 1, 1, '', 1)`;
          if (!message.messageId.endsWith(":hangs")) return;
          yield* Deferred.succeed(reached, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(hungUp, undefined)),
          );
        }).pipe(Effect.orDie),
    });
    const server = yield* Layer.build(
      HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provide(services),
      ),
    );
    const { address } = Context.get(server, HttpServer.HttpServer);
    if (typeof address === "string" || !("port" in address)) throw new Error("no port");
    const post = (
      id: string,
      header?: string,
      signal?: AbortSignal,
      messageId = `cp-remote-send:agent:${id}`,
    ) =>
      fetch(`http://127.0.0.1:${address.port}/api/orchestration/dispatch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(header === undefined ? {} : { [LOOKS_UP_START_HEADER]: header }),
        },
        body: encodeJson({
          type: "thread.turn.start",
          commandId: `command-${id}`,
          threadId: "agent",
          message: { messageId, role: "user", text: "test", attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: "2026-12-18T03:40:46.423Z",
        }),
        ...(signal ? { signal } : {}),
      });
    const sent = (...input: Parameters<typeof post>) =>
      Effect.promise(() => post(...input).then(async (r) => [r.status, await r.text()][0])).pipe(
        Effect.map((status) => {
          expect(status).toBe(200);
          return (commands.at(-1) as { options?: unknown }).options;
        }),
      );
    const unanswered = (id: string) =>
      sql<{ unanswered: number }>`SELECT unanswered FROM waiting_turn_starts
        WHERE message_id = ${`cp-remote-send:agent:${id}`}`.pipe(
        Effect.map((rows) => rows[0]?.unanswered),
      );

    // Sent directly, or not to be told apart from that. A strange header is no promise.
    for (const [id, header] of [
      ["0b6c", undefined],
      ["instruction-1", undefined],
      ["peer:reply:1", undefined],
      ["odd", "yes"],
      ["empty", ""],
    ] as const) {
      expect(yield* sent(id, header), id).toEqual({ unansweredStart: true });
      expect(yield* unanswered(id), id).toBe(0);
    }
    // An older home sends these again itself, and a newer one looks its starts up.
    const ordinary = [
      ["result:1", undefined],
      ["peer:1", undefined],
      ["a".repeat(64), undefined],
      ["instruction-2", "1"],
    ] as const;
    for (const [id, header] of ordinary) expect(yield* sent(id, header), id).toBeUndefined();
    expect(yield* sent("other", undefined, undefined, "typed-by-a-user")).toBeUndefined();
    // Only a machine link is a home.
    setPrincipal({ ...linked, scopes: [...linked.scopes, "access:write"] });
    expect(yield* sent("not-a-link")).toBeUndefined();
    setPrincipal(linked);

    // A home that gave up never got the answer: its request ends here as well.
    const gaveUp = new AbortController();
    const lost = post("hangs", undefined, gaveUp.signal).catch(() => "gave up");
    yield* Deferred.await(reached);
    gaveUp.abort();
    expect(yield* Effect.promise(() => lost)).toBe("gave up");
    yield* Deferred.await(hungUp);
    yield* sent("later");
    expect(yield* unanswered("later")).toBe(0);
    expect(yield* unanswered("hangs")).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
