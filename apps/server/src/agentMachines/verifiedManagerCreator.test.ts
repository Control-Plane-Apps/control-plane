import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, type RemoteAgentRecord } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  HttpClient,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { managerProof } from "./linkTokenRoute.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { layerTest } from "../serverSettings.ts";
import { RemoteAgentStore } from "./RemoteAgentStore.ts";
import { checkManagerProof, MANAGER_PROOF_PATH } from "./remoteManager.ts";
import { makeRecord } from "./testFixtures.ts";
import {
  makeVerifiedManagerCreator,
  makeVerifiedManagerCreatorWithOptions,
} from "./verifiedManagerCreator.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const manager = makeRecord({ threadId: "manager", manager: true, peerCreatedAt: "peer-time" });
const { machineId, peerProjectId, createdAt, homeProjectId, threadId, creatorThreadId } = manager;
const creatorPlacement = { machineId, peerProjectId, createdAt, peerCreatedAt: "peer-time" };
const child = { ...makeRecord({ creatorThreadId: threadId }), creatorPlacement };
const proof = {
  machineId,
  peerProjectId,
  homeProjectId,
  creatorThreadId,
  threadId,
  peerCreatedAt: "peer-time",
};

it.effect("requires the current grant and refuses a repin after revocation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects(project_id, assistant_json, deleted_at)`;
    yield* sql`CREATE TABLE projection_threads(thread_id,project_id,created_at,pinned_at,archived_at,deleted_at,settled_at)`;
    yield* sql`CREATE TABLE orchestration_events(sequence,aggregate_kind,stream_id,event_type,command_id,payload_json,metadata_json)`;
    yield* sql`CREATE TABLE projection_thread_messages(thread_id,role,message_id,source_json)`;
    yield* sql`INSERT INTO projection_projects VALUES (${peerProjectId},NULL,NULL)`;
    yield* sql`INSERT INTO projection_threads VALUES ('manager',${peerProjectId},'peer-time','pin',NULL,NULL,NULL)`;
    yield* sql`INSERT INTO orchestration_events VALUES (1,'thread','manager','thread.created','cp-agent-create:coordinator:x',
      json_object('projectId',${peerProjectId},'createdAt','peer-time'),
      json_object('remoteManager',json_object('machineId','home','projectId',${homeProjectId},'creatorThreadId','coordinator')))`;
    yield* sql`INSERT INTO projection_thread_messages VALUES ('manager','user','cp-agent-message:coordinator:x',
      json_object('kind','agent','threadId','coordinator','placementHome',json_object('machineId','home','projectId',${homeProjectId})))`;
    const request = (subject: string) =>
      managerProof.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://peer.example" + MANAGER_PROOF_PATH, {
              method: "POST",
              headers: { authorization: "Bearer synthetic" },
              body: JSON.stringify(proof),
            }),
          ),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EnvironmentAuth)({
              authenticateHttpRequest: () =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("synthetic"),
                  subject,
                  method: "bearer-access-token" as const,
                  scopes: ["orchestration:read", "orchestration:operate"] as const,
                }),
            }),
            Layer.mock(ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make(machineId)),
            }),
          ),
        ),
        Effect.map((response) => HttpServerResponse.toWeb(response)),
      );
    expect((yield* request("one-time-token")).status).toBe(403);
    const response = yield* request("agent-machine:home");
    expect(yield* Effect.promise(() => response.json())).toEqual({ verified: true });
    const check = checkManagerProof(sql, "home", machineId, proof);
    expect(yield* check).toBe(true);
    expect(yield* checkManagerProof(sql, "other", machineId, proof)).toBe(false);
    expect(
      yield* checkManagerProof(sql, "home", machineId, { ...proof, peerCreatedAt: "replacement" }),
    ).toBe(false);
    yield* sql`UPDATE projection_threads SET pinned_at = NULL`;
    yield* sql`INSERT INTO orchestration_events VALUES (2,'thread','manager','thread.unpinned',NULL,'{}','{}')`;
    expect(yield* check).toBe(false);
    yield* sql`UPDATE projection_threads SET pinned_at = 'again'`;
    expect(yield* check).toBe(false);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "requires fresh authenticated proof outside transactions and rechecks both placements",
  () => {
    let rows: RemoteAgentRecord[] = [manager, child];
    let requests = 0;
    let replace: RemoteAgentRecord[] | undefined;
    let supported = true;
    let verified = true;
    const client = HttpClient.make((request, url) => {
      requests++;
      if (url.pathname === MANAGER_PROOF_PATH) {
        if (replace) rows = replace;
        const authenticated =
          request.headers.authorization === "Bearer synthetic" &&
          request.body._tag === "Uint8Array" &&
          new TextDecoder().decode(request.body.body).includes("peer-time");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ verified: authenticated && verified }),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            environmentId: machineId,
            label: "Peer",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.122",
            orchestrationProtocolVersion: 1,
            capabilities: supported ? { remoteManagerV1: true } : {},
          }),
        ),
      );
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_projects(project_id, assistant_json, deleted_at)`;
      yield* sql`CREATE TABLE projection_threads(thread_id,project_id,archived_at,deleted_at,settled_at)`;
      yield* sql`INSERT INTO projection_projects VALUES (${homeProjectId},json_object('coordinatorThreadId','coordinator'),NULL)`;
      yield* sql`INSERT INTO projection_threads VALUES ('coordinator',${homeProjectId},NULL,NULL,NULL)`;
      const verify = yield* makeVerifiedManagerCreator;
      const check = verify(child, manager);
      expect(yield* sql.withTransaction(check)).toBe(false);
      expect(
        yield* verify(
          { ...child, creatorPlacement: { ...creatorPlacement, createdAt: "old" } },
          manager,
        ),
      ).toBe(false);
      rows = [child, manager, manager];
      expect(yield* check).toBe(false);
      rows = [child, { ...manager, waitId: "hold" }];
      expect(yield* check).toBe(false);
      expect(requests).toBe(0);
      rows = [child, manager];
      expect(yield* check).toBe(true);
      verified = false;
      expect(yield* check).toBe(false);
      verified = true;
      supported = false;
      expect(yield* check).toBe(false);
      supported = true;
      replace = [child, { ...manager, peerCreatedAt: "replacement" }];
      expect(yield* check).toBe(false);
      rows = [child, manager];
      replace = [manager, { ...child, createdAt: "replacement" }];
      expect(yield* check).toBe(false);
      rows = [child, manager];
      replace = undefined;
      yield* sql`UPDATE projection_projects SET assistant_json = '{}'`;
      expect(yield* check).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeSqliteClient.layer({ filename: ":memory:" }),
          Layer.succeed(HttpClient.HttpClient, client),
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("home")),
          }),
          Layer.mock(RemoteAgentStore)({ listForStatus: Effect.sync(() => rows) }),
          Layer.mock(ServerSecretStore)({
            get: () =>
              Effect.succeed(
                Option.some(
                  new TextEncoder().encode(
                    JSON.stringify({
                      tagged: true,
                      token: "synthetic",
                      expiresAt: "2099-01-01T00:00:00Z",
                    }),
                  ),
                ),
              ),
          }),
          layerTest({
            agentPlacement: {
              machines: {
                [machineId]: {
                  label: "Peer",
                  baseUrl: "https://peer.example",
                  enabled: true,
                  preference: 50,
                },
              },
            },
          }),
        ),
      ),
    );
  },
);

it.effect("fails closed without machine services", () =>
  Effect.gen(function* () {
    expect(yield* (yield* makeVerifiedManagerCreator)(child, manager)).toBe(false);
  }),
);

it.effect(
  "caches peer identity and manager proof with single-flight dedupe, negative TTL, syncTimeout, and local fail-closed checks",
  () => {
    const secondChild = { ...child, threadId: "child-2" };
    const rows: RemoteAgentRecord[] = [manager, child, secondChild];
    let descriptorRequests = 0;
    let proofRequests = 0;
    let token = "synthetic";
    let peerMode: "ok" | "unreachable" | "slow" = "ok";
    const slowGate = Deferred.makeUnsafe<void>();

    const client = HttpClient.make((request, url) =>
      Effect.gen(function* () {
        if (peerMode === "slow") {
          yield* Deferred.await(slowGate);
        }
        if (peerMode === "unreachable") {
          return yield* Effect.fail("unreachable" as never);
        }
        if (url.pathname === MANAGER_PROOF_PATH) {
          proofRequests += 1;
          return HttpClientResponse.fromWeb(request, Response.json({ verified: true }));
        }
        descriptorRequests += 1;
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            environmentId: machineId,
            label: "Peer",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.122",
            orchestrationProtocolVersion: 1,
            capabilities: { remoteManagerV1: true },
          }),
        );
      }),
    );

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_projects(project_id, assistant_json, deleted_at)`;
      yield* sql`CREATE TABLE projection_threads(thread_id,project_id,archived_at,deleted_at,settled_at)`;
      yield* sql`INSERT INTO projection_projects VALUES (${homeProjectId},json_object('coordinatorThreadId','coordinator'),NULL)`;
      yield* sql`INSERT INTO projection_threads VALUES ('coordinator',${homeProjectId},NULL,NULL,NULL)`;

      const verify = yield* makeVerifiedManagerCreatorWithOptions({
        positiveCacheTtl: Duration.seconds(30),
        negativeCacheTtl: Duration.seconds(10),
        syncTimeout: Duration.millis(250),
      });

      // Concurrent calls for two workers under the same manager dedupe to 1 descriptor + 1 proof.
      const [first, second] = yield* Effect.all(
        [verify(child, manager), verify(secondChild, manager)],
        { concurrency: "unbounded" },
      );
      expect(first).toBe(true);
      expect(second).toBe(true);
      expect(descriptorRequests).toBe(1);
      expect(proofRequests).toBe(1);

      // Within positive TTL, repeated reads hit cache with 0 network calls.
      yield* TestClock.adjust(Duration.seconds(15));
      expect(yield* verify(child, manager)).toBe(true);
      expect(descriptorRequests).toBe(1);
      expect(proofRequests).toBe(1);

      // Local invalidation (archived project) fails closed immediately even during warm positive cache.
      yield* sql`UPDATE projection_projects SET assistant_json = json_object('coordinatorThreadId','coordinator','archivedAt','2026-01-01T00:00:00Z')`;
      expect(yield* verify(child, manager)).toBe(false);
      yield* sql`UPDATE projection_projects SET assistant_json = json_object('coordinatorThreadId','coordinator')`;

      // Token rotation invalidates proof cache key and re-verifies with new token.
      token = "rotated";
      expect(yield* verify(child, manager)).toBe(true);
      expect(descriptorRequests).toBe(1); // identity still warm
      expect(proofRequests).toBe(2);

      // Expire positive TTL and simulate an unreachable peer: caches negative result for 10s.
      yield* TestClock.adjust(Duration.seconds(31));
      peerMode = "unreachable";
      expect(yield* verify(child, manager)).toBe(false);
      const descriptorsAfterUnreachable = descriptorRequests;
      const proofsAfterUnreachable = proofRequests;
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* verify(child, manager)).toBe(false);
      expect(descriptorRequests).toBe(descriptorsAfterUnreachable);
      expect(proofRequests).toBe(proofsAfterUnreachable);

      // Expire negative TTL and simulate a hung peer: caps synchronous wait at syncTimeout (250ms).
      yield* TestClock.adjust(Duration.seconds(6));
      peerMode = "slow";
      const slowFiber = yield* verify(child, manager).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(250));
      expect(yield* Fiber.join(slowFiber)).toBe(false);

      // Once the slow background probe eventually completes, subsequent reads see the cached result.
      peerMode = "ok";
      yield* Deferred.succeed(slowGate, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(yield* verify(child, manager)).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeSqliteClient.layer({ filename: ":memory:" }),
          Layer.succeed(HttpClient.HttpClient, client),
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("home")),
          }),
          Layer.mock(RemoteAgentStore)({ listForStatus: Effect.sync(() => rows) }),
          Layer.mock(ServerSecretStore)({
            get: () =>
              Effect.sync(() =>
                Option.some(
                  new TextEncoder().encode(
                    encodeJson({
                      tagged: true,
                      token,
                      expiresAt: "2099-01-01T00:00:00Z",
                    }),
                  ),
                ),
              ),
          }),
          layerTest({
            agentPlacement: {
              machines: {
                [machineId]: {
                  label: "Peer",
                  baseUrl: "https://peer.example",
                  enabled: true,
                  preference: 50,
                },
              },
            },
          }),
        ),
      ),
    );
  },
);
