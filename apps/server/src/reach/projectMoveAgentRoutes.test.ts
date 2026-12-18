// @effect-diagnostics nodeBuiltinImport:off - ephemeral loopback HTTP servers.
import { replaceDecision } from "../../scripts/publish-agent-capacity.ts";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { ThreadsToolkitHandlersLive } from "../mcp/toolkits/threads/handlers.ts";
import { ThreadsToolkit, AgentMessageResult } from "../mcp/toolkits/threads/tools.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { HttpRouter, HttpServer, HttpServerResponse, FetchHttpClient } from "effect/unstable/http";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { AgentMachinesLive, agentMachineSecretName } from "../agentMachines/AgentMachines.ts";
import { linkTokenSubject } from "../agentMachines/linkToken.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION } from "../agentMachines/AgentMachineClient.ts";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import { reachRouteLayer } from "./route.ts";
import { RemoteAgentsLive } from "../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore, RemoteAgentStoreLive } from "../agentMachines/RemoteAgentStore.ts";
import { registerProjectTerminalCheck } from "./projectMoveFence.ts";
import { verifyMoveWaits, isMoveWaitCandidate } from "./projectMoveAgentRoutes.ts";
import { fixtureCapacityHost, makeRecord } from "../agentMachines/testFixtures.ts";
import { ServerConfig } from "../config.ts";
import { agentDeliveryStartId } from "../orchestration/agentProtocol.ts";
import { AgentLineage } from "../orchestration/agentLineage.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import {
  makeScheduleEngineLayer,
  makeScheduleFixture,
} from "../schedules/schedules.testFixtures.ts";
import { Reach, ReachLive } from "./Reach.ts";

import { openBacklog } from "../approvedBacklog.ts";
import { ProjectCoordinatorMove, ProjectCoordinatorMoveLive } from "./ProjectCoordinatorMove.ts";

const encodeDecision = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeProvider = Schema.decodeEffect(ServerProvider);
const decodePeerMessage = Schema.decodeUnknownEffect(AgentMessageResult);

const exerciseMove = (firstOffice: string, nextOffice: string, awake: boolean) => {
  return () =>
    Effect.scoped(
      Effect.gen(function* () {
        const origin = ProjectId.make("old-project"),
          target = ProjectId.make("new-project"),
          workerProject = ProjectId.make("worker-project");
        const coordinator = ThreadId.make("coordinator"),
          worker = ThreadId.make("worker-thread");
        const move = "transfer";
        const machines = ["origin", "target", firstOffice, nextOffice, "next-origin"].map((id) => ({
          id,
          label: id,
        }));
        const provider = yield* decodeProvider({
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          version: "1",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [{ slug: "gpt-5-codex", name: "Synthetic", isCustom: false, capabilities: null }],
        });
        let originRoot: string | undefined;
        const git = (cwd: string, ...args: string[]) =>
          Effect.try(() => NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" }));
        const addresses = new Map<string, string>();
        const setup = (machine: string, id: ProjectId) =>
          Effect.gen(function* () {
            const descriptor = {
              environmentId: EnvironmentId.make(machine),
              label: machine,
              platform: { os: "linux" as const, arch: "x64" as const },
              serverVersion: "0.0.96",
              orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
              capabilities: { repositoryIdentity: true },
            };
            const identity = { getEnvironmentId: Effect.succeed(descriptor.environmentId) };
            const settings = Layer.mock(ServerSettingsService)({
              getSettings: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                agentPlacement: {
                  ...DEFAULT_SERVER_SETTINGS.agentPlacement,
                  machines: Object.fromEntries(
                    machines
                      .filter((m) => m.id !== machine)
                      .map((m) => [
                        m.id,
                        {
                          label: m.label,
                          baseUrl: addresses.get(m.id) ?? "http://127.0.0.1:1",
                          enabled: true,
                          preference: 50,
                        },
                      ]),
                  ),
                },
              })),
            });
            const foundation = Layer.mergeAll(
              ProjectionProjectRepositoryLive,
              ProjectionThreadMessageRepositoryLive,
              RemoteAgentStoreLive,
              AgentLineage.layer,
              Layer.succeed(Environment.ServerEnvironmentIdentity, identity),
              Layer.succeed(Environment.ServerEnvironment, {
                ...identity,
                getDescriptor: Effect.succeed(descriptor),
              }),
              settings,
              makeProviderRegistryLayer([provider]),
              Secrets.layer,
              FetchHttpClient.layer,
            ).pipe(
              Layer.provideMerge(
                makeScheduleEngineLayer("move-route-" + machine, {
                  ...identity,
                  getDescriptor: Effect.succeed(descriptor),
                }).pipe(Layer.provide(fixtureCapacityHost)),
              ),
            );
            const base = ProjectCoordinatorMoveLive.pipe(
              Layer.provideMerge(Layer.merge(RemoteAgentsLive, ReachLive)),
              Layer.provideMerge(AgentMachinesLive),
              Layer.provideMerge(Auth.layer),
              Layer.provideMerge(foundation),
            );
            const server = NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
            });
            const env = yield* Layer.build(Layer.merge(base, server));
            const runtimeLayer = Layer.succeedContext(env);
            const http = Context.get(env, HttpServer.HttpServer);
            if (http.address._tag !== "InetAddressV4")
              throw new Error("Expected a loopback TCP listener.");
            addresses.set(machine, "http://127.0.0.1:" + http.address.port);
            const routes = Layer.mergeAll(
              HttpRouter.add(
                "GET",
                "/api/orchestration/shell",
                Effect.flatMap(ProjectionSnapshotQuery, (query) => query.getShellSnapshot()).pipe(
                  Effect.map(HttpServerResponse.jsonUnsafe),
                  Effect.orDie,
                ),
              ),
              reachRouteLayer,
              HttpRouter.add(
                "GET",
                "/.well-known/t3/environment",
                HttpServerResponse.jsonUnsafe(descriptor),
              ),
            );
            yield* Layer.build(
              HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
                Layer.provide(runtimeLayer),
              ),
            );
            return yield* Effect.provide(
              Effect.gen(function* () {
                const fixture = yield* makeScheduleFixture,
                  config = yield* ServerConfig,
                  fs = yield* FileSystem.FileSystem;
                const root = config.stateDir + "/checkout";
                yield* fs.makeDirectory(root, { recursive: true });
                if (originRoot) {
                  yield* git(root, "clone", "--local", originRoot, ".");
                  yield* git(
                    root,
                    "remote",
                    "set-url",
                    "origin",
                    "https://example.invalid/synthetic/project.git",
                  );
                } else {
                  yield* git(root, "init", "-b", "main");
                  yield* git(
                    root,
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "Synthetic",
                  );
                  yield* git(
                    root,
                    "remote",
                    "add",
                    "origin",
                    "https://example.invalid/synthetic/project.git",
                  );
                  yield* git(
                    root,
                    "remote",
                    "add",
                    "upstream",
                    "git@example.invalid:parent/project.git",
                  );
                  originRoot = root;
                }
                yield* fixture.dispatch({
                  type: "project.create",
                  projectId: id,
                  commandId: CommandId.make("init"),
                  title: machine,
                  workspaceRoot: root,
                  createdAt: yield* fixture.now,
                });
                const store = yield* RemoteAgentStore,
                  sql = yield* SqlClient.SqlClient,
                  query = yield* ProjectionSnapshotQuery;
                const reach = yield* Reach,
                  auth = yield* Auth.EnvironmentAuth,
                  secrets = yield* Secrets.ServerSecretStore;
                const issue = (holder: string) =>
                  auth.issueSession({
                    subject: linkTokenSubject(holder),
                    scopes: [AuthOrchestrationOperateScope],
                  });
                const save = (peer: string, session: Effect.Success<ReturnType<typeof issue>>) =>
                  secrets.set(
                    agentMachineSecretName(peer),
                    new TextEncoder().encode(
                      JSON.stringify({
                        token: session.token,
                        expiresAt: DateTime.formatIso(session.expiresAt),
                        tagged: true,
                      }),
                    ),
                  );
                const toolkit = yield* ThreadsToolkit.pipe(
                  Effect.provide(ThreadsToolkitHandlersLive),
                );
                const message = (scope: ThreadId, text: string) =>
                  toolkit
                    .handle("cp_agent_message", {
                      to: coordinator,
                      message: text,
                      notifyCoordinator: false,
                    })
                    .pipe(
                      Stream.unwrap,
                      Stream.runCollect,
                      Effect.flatMap((chunk) => decodePeerMessage(chunk.at(-1)?.result)),
                      Effect.provideService(McpInvocationContext, {
                        environmentId: descriptor.environmentId,
                        threadId: scope,
                        providerSessionId: "synthetic-session",
                        providerInstanceId: ProviderInstanceId.make("codex"),
                        capabilities: new Set(["agents"] as const),
                        issuedAt: 0,
                      }),
                      Effect.provide(runtimeLayer),
                    );
                const send = (dest: string, input: unknown, sender = worker) =>
                  reach.call(
                    { id: dest, label: dest },
                    "agent.peers",
                    input,
                    { threadId: sender, threadTitle: "Worker" },
                    Schema.Unknown,
                    { fresh: true },
                  );
                const management = yield* ProjectCoordinatorMove;
                const manage = (
                  operation: "preflight" | "move" | "rollback",
                  approvalDigest?: string,
                  moveId = move,
                ) =>
                  management.manage({
                    action: "coordinatorMove",
                    operation,
                    projectId: id,
                    destinationId: "target",
                    moveId,
                    ...(approvalDigest ? { approvalDigest } : {}),
                  });
                return {
                  stateDir: config.stateDir,
                  publish: (state: "hold" | "admit") =>
                    Effect.gen(function* () {
                      const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
                      return replaceDecision(
                        config.stateDir + "/agent-capacity.json",
                        encodeDecision({
                          boot: "fixture",
                          generation: state + sampledAt,
                          machine,
                          execution: { worker: true, manager: true, standing: true },
                          environmentId: machine,
                          sampledAt,
                          expiresAt: sampledAt + 15000,
                          state,
                          available: { bytes: 4096, millicores: 4000 },
                          projects: { [id]: { bytes: 512, millicores: 500 } },
                          accounted: {},
                        }),
                      );
                    }),
                  fixture,
                  store,
                  sql,
                  reach,
                  query,
                  machine,
                  save,
                  issue,
                  send,
                  message,
                  manage,
                };
              }),
              env,
            );
          });
        const src = yield* setup("origin", origin),
          dst = yield* setup("target", target),
          guest = yield* setup(firstOffice, workerProject);
        const otherOffice = yield* setup(nextOffice, workerProject);
        const replacementProject = ProjectId.make("replacement-project");
        const replacement = yield* setup("next-origin", replacementProject);
        for (const holder of [src, dst, guest, otherOffice, replacement])
          for (const issuer of [src, dst, guest, otherOffice, replacement]) {
            if (holder.machine !== issuer.machine)
              yield* holder.save(issuer.machine, yield* issuer.issue(holder.machine));
          }
        yield* src.fixture.createThread(origin, coordinator, "Coordinator");
        yield* src.fixture.dispatch({
          type: "project.meta.update",
          projectId: origin,
          commandId: CommandId.make("mark"),
          // Seven distinct replies plus headroom for the final rejection to
          // exercise route ambiguity independently of the peer message budget.
          assistant: {
            coordinatorThreadId: coordinator,
            peerMessageLimits: { total: 8, perSender: 4 },
          },
        });
        const settled = ThreadId.make("settled-worker");
        const attachWorker = (host: typeof src, home: ProjectId, id: ThreadId, execution = guest) =>
          Effect.gen(function* () {
            yield* execution.fixture.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cp-agent-create:" + coordinator + ":" + id),
              threadId: id,
              projectId: workerProject,
              title: "Worker",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5-codex",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: yield* execution.fixture.now,
            });
            const begin = execution.fixture.dispatch({
              type: "thread.turn.start",
              runtimeMode: "full-access",
              interactionMode: "default",
              threadId: id,
              commandId: CommandId.make("prompt-" + id),
              createdAt: yield* execution.fixture.now,
              message: {
                messageId: MessageId.make("cp-agent-message:" + coordinator + ":" + id),
                role: "user",
                text: "Synthetic task",
                attachments: [],
                source: {
                  kind: "agent",
                  threadId: coordinator,
                  threadTitle: "Coordinator",
                  placementHome: { machineId: host.machine, projectId: home },
                },
              },
            });
            if (execution === otherOffice) {
              yield* execution.publish("hold");
              const refusal = yield* Effect.result(begin);
              expect(refusal._tag).toBe("Failure");
              expect(
                yield* execution.sql`SELECT 1 FROM agent_admission WHERE thread_id=${id}`,
              ).toHaveLength(0);
            }
            yield* execution.publish("admit");
            yield* begin;
            expect(
              yield* execution.sql`SELECT 1 FROM agent_admission WHERE thread_id=${id}`,
            ).toHaveLength(1);
            yield* execution.fixture.setSession(id, "running", TurnId.make("task-" + id));
            {
              const held = makeRecord({
                threadId: id,
                machineId: execution.machine,
                peerProjectId: workerProject,
                homeProjectId: home,
                waitId: id + ":1234",
              });
              const verify = () => verifyMoveWaits(host.reach, [held], host.machine, home);
              expect((yield* Effect.result(verify()))._tag).toBe("Failure");
              const messageId = MessageId.make("answer-" + id);
              const turnId = TurnId.make("task-" + id);
              yield* execution.fixture.dispatch({
                type: "thread.message.assistant.delta",
                commandId: CommandId.make("delta-" + id),
                threadId: id,
                messageId,
                turnId,
                delta: "Finished",
                createdAt: yield* execution.fixture.now,
              });
              expect((yield* Effect.result(verify()))._tag).toBe("Failure");
              yield* execution.fixture.dispatch({
                type: "thread.message.assistant.complete",
                commandId: CommandId.make("complete-" + id),
                threadId: id,
                messageId,
                turnId,
                createdAt: yield* execution.fixture.now,
              });
            }
            // Moving a Project requires idle workers with their adopted task still in history.
            yield* execution.fixture.setSession(id, "ready");
            yield* host.store.put(
              makeRecord({
                threadId: id,
                homeProjectId: home,
                creatorThreadId: coordinator,
                machineId: execution.machine,
                peerProjectId: workerProject,
              }),
            );
          });
        yield* attachWorker(src, origin, worker);
        const held = {
          ...Option.getOrThrow(yield* src.store.get(worker)),
          waitId: worker + ":1234",
        };
        yield* verifyMoveWaits(src.reach, [held], src.machine, origin);
        const unregister = registerProjectTerminalCheck(guest.sql, () => Effect.succeed(true));
        expect(
          (yield* Effect.result(verifyMoveWaits(src.reach, [held], src.machine, origin)))._tag,
        ).toBe("Failure");
        unregister();
        for (const invalid of [
          { ...held, state: "settled" as const, endedAt: yield* src.fixture.now },
          { ...held, peerProjectId: "unrelated" },
          { ...held, placementOrigin: { machineId: src.machine, projectId: "other" } },
        ]) {
          expect(
            (yield* Effect.result(verifyMoveWaits(src.reach, [invalid], src.machine, origin)))._tag,
          ).toBe("Failure");
        }
        expect(isMoveWaitCandidate({ ...held, waitId: worker + ":2026-01-01T00:00:00Z" })).toBe(
          false,
        );
        expect(isMoveWaitCandidate({ ...held, waitId: "manual-recovery" })).toBe(false);
        expect(isMoveWaitCandidate({ ...held, stoppingAt: yield* src.fixture.now })).toBe(false);
        expect(isMoveWaitCandidate({ ...held, state: "lost" })).toBe(false);
        yield* attachWorker(src, origin, settled);
        yield* guest.fixture.dispatch({
          type: "thread.settle",
          threadId: settled,
          commandId: CommandId.make("settle-guest"),
        });
        const waitId = settled + ":1234";
        const settledRecord = {
          ...Option.getOrThrow(yield* src.store.get(settled)),
          state: "settled" as const,
          endedAt: yield* src.fixture.now,
          waitId,
        };
        const legacy = {
          ...Option.getOrThrow(yield* src.store.get(settled)),
          waitId,
          firstMessageId: "cp-agent-message:" + coordinator + ":" + settled,
        };
        for (const invalid of [
          { ...legacy, firstMessageId: "cp-agent-message:coordinator:other" },
          { ...legacy, peerCreatedAt: "wrong" },
          { ...legacy, creatorThreadId: "other" },
          { ...legacy, firstMessageId: "" },
        ]) {
          expect(
            (yield* Effect.result(verifyMoveWaits(src.reach, [invalid], src.machine, origin)))._tag,
          ).toBe("Failure");
        }
        const transported = awake ? legacy : settledRecord;
        yield* src.store.put(transported);
        yield* verifyMoveWaits(src.reach, [settledRecord], src.machine, origin);
        const checked = (yield* src.manage("preflight")).coordinatorMove;
        expect(checked?.ready, checked?.detail).toBe(true);
        const activated = (yield* src.manage("move", checked?.approvalDigest)).coordinatorMove;
        expect(activated?.phase, activated?.detail).toBe("active");
        expect((yield* dst.store.listForMove).map((record) => record.threadId).sort()).toEqual([
          settled,
          worker,
        ]);
        expect(Option.getOrThrow(yield* dst.store.get(settled))).toMatchObject({
          state: transported.state,
          waitId,
          preservedMoveWaitId: waitId,
          inFlight: null,
          queuedSends: [],
        });
        expect(
          yield* guest.sql`SELECT 1 FROM worker_return_routes WHERE thread_id=${settled}`,
        ).toEqual([]);
        expect(
          yield* src.sql`SELECT 1 FROM project_move_agent_relays WHERE thread_id=${settled}`,
        ).toEqual([]);
        const reply = {
          threadId: worker,
          projectId: workerProject,
          action: "message",
          thread: coordinator,
          message: "Synthetic reply after move",
          notify: false,
        };
        yield* guest.message(worker, reply.message);
        yield* guest.message(worker, reply.message);
        const messages = (query: typeof dst.query, sender = worker) =>
          query
            .getThreadDetailById(coordinator)
            .pipe(
              Effect.map((record) =>
                Option.getOrThrow(record).messages.filter((m) => m.source?.threadId === sender),
              ),
            );
        const delivered = yield* messages(dst.query);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.text).toContain(reply.message);
        expect(yield* messages(src.query)).toHaveLength(0);
        expect((yield* Effect.result(dst.send("origin", reply)))._tag).toBe("Failure");
        expect(
          (yield* Effect.result(guest.send("origin", { ...reply, projectId: "other" })))._tag,
        ).toBe("Failure");
        yield* dst.sql`INSERT INTO project_move_receipts (project_id,peer_id,peer_project_id,move_id,role,phase) VALUES (${target},'origin',${origin},'replacement','source','rolled-back')`;
        expect((yield* Effect.result(guest.send("origin", reply)))._tag).toBe("Failure");
        expect((yield* Effect.result(guest.message(worker, "Stale receipt")))._tag).toBe("Failure");
        expect(yield* messages(dst.query)).toHaveLength(1);
        yield* dst.sql`DELETE FROM project_move_receipts WHERE move_id='replacement'`;
        // A queued peer message must be consumed before the coordinator can move back.
        // Exercise the durable delivery and turn lifecycle without starting a model provider.
        const laterWorker = ThreadId.make("destination-worker");
        const completedResult = (execution: typeof guest, id: ThreadId) =>
          Effect.gen(function* () {
            const record = Option.getOrThrow(yield* dst.store.get(id));
            expect(record).toMatchObject({
              machineId: execution.machine,
              peerProjectId: workerProject,
              homeProjectId: target,
              creatorThreadId: coordinator,
            });
            yield* verifyMoveWaits(
              dst.reach,
              [{ ...record, waitId: id + ":1234" }],
              dst.machine,
              target,
            );
            const detail = Option.getOrThrow(yield* execution.query.getThreadDetailById(id));
            expect(detail.latestTurn?.state).toBe("completed");
            const result = detail.latestTurn?.assistantMessageId;
            if (!result) throw new Error("Missing completed Office result");
            expect(detail.messages.filter((message) => message.id === result)).toMatchObject([
              { role: "assistant", text: "Finished" },
            ]);
            return result;
          });
        const formerHome = addresses.get("origin")!;
        addresses.delete("origin");
        const stale = ThreadId.make("stale-start");
        if (awake) {
          const attempt = yield* Effect.result(src.fixture.createThread(origin, stale, "Stale"));
          expect(attempt._tag).toBe("Failure");
        }
        // The Mini owns this synthetic queue. A disconnected but awake laptop
        // cannot claim it. No laptop service runs while recovering the next step.
        const queuePath = dst.stateDir + "/synthetic-queue.sqlite";
        let queue = openBacklog(queuePath);
        yield* Effect.addFinalizer(() => Effect.sync(() => queue.close()));
        const first = { projectId: target, assignmentId: "approved", phaseId: "first" };
        const next = { ...first, phaseId: "next" };
        const stopped = { ...first, phaseId: "stopped" };
        for (const id of [first, next, stopped]) {
          queue.add({
            ...id,
            owner: coordinator,
            dependencies: id === first ? [] : [first],
            action: "Synthetic follow-up",
            stopCondition: "Stop",
            destinationId: id === first ? guest.machine : otherOffice.machine,
          });
          queue.approve(id, id.phaseId);
        }
        const gates = (id: typeof first, destinationId: string) => ({
          projectId: target,
          owner: coordinator,
          available: true,
          hold: null,
          capacity: {
            now: 100,
            checks: [
              {
                ...id,
                attempt: 1,
                decisionId: id.phaseId,
                destinationId,
                result: { offer: { environmentId: destinationId, expiresAt: 101 } },
              },
            ],
          },
        });
        const firstGate = gates(first, guest.machine);
        const nextGate = gates(next, otherOffice.machine);
        expect(queue.claim({ ...firstGate, projectId: origin })).toBeNull();
        expect(queue.claim(nextGate)).toBeNull();
        const start = queue.claim(firstGate)!;
        expect(start.phaseId).toBe(first.phaseId);
        yield* attachWorker(dst, target, laterWorker);
        queue.receipt(start, coordinator, "started", laterWorker);
        const dependent = "Former home is disconnected";
        yield* guest.message(worker, dependent);
        yield* guest.message(worker, dependent);
        const offline = yield* messages(dst.query);
        expect(offline).toHaveLength(2);
        expect(offline[1]?.text).toContain(dependent);
        const reachableReply = "Reply directly to the active destination";
        yield* guest.message(laterWorker, reachableReply);
        const directMessages = yield* messages(dst.query, laterWorker);
        expect(directMessages).toHaveLength(1);
        expect(directMessages[0]?.text).toContain(reachableReply);
        // Peer traffic is independent of the completed provider turn.
        expect(queue.claim(nextGate)).toBeNull();
        const firstResult = yield* completedResult(guest, laterWorker);
        queue.receipt(start, coordinator, "completed", firstResult);
        queue.stop(stopped, "Operator Stop");
        queue.close();
        queue = openBacklog(queuePath);
        expect(queue.claim(gates(stopped, otherOffice.machine))).toBeNull();
        expect(queue.claim({ ...nextGate, hold: "paused" })).toBeNull();
        expect(
          queue.claim({ ...nextGate, capacity: { ...nextGate.capacity, now: 101 } }),
        ).toBeNull();
        const step = queue.claim(nextGate)!;
        expect(step.phaseId).toBe(next.phaseId);
        const secondWorker = ThreadId.make("second-office-worker");
        yield* attachWorker(dst, target, secondWorker, otherOffice);
        queue.receipt(step, coordinator, "started", secondWorker);
        yield* otherOffice.message(secondWorker, "Dependent step completed");
        const secondMessages = yield* messages(dst.query, secondWorker);
        expect(secondMessages).toHaveLength(1);
        const secondResult = yield* completedResult(otherOffice, secondWorker);
        queue.receipt(step, coordinator, "completed", secondResult);
        addresses.set("origin", formerHome);
        expect(Option.isNone(yield* src.query.getThreadDetailById(stale))).toBe(true);
        queue.close();
        queue = openBacklog(queuePath);
        expect(yield* completedResult(guest, laterWorker)).toBe(firstResult);
        expect(yield* completedResult(otherOffice, secondWorker)).toBe(secondResult);
        queue.receipt(start, coordinator, "completed", firstResult);
        queue.receipt(step, coordinator, "completed", secondResult);
        for (const machine of [src, dst, guest, otherOffice]) {
          const rows = yield* machine.sql`
            SELECT thread_id FROM projection_threads
            WHERE thread_id IN (${laterWorker}, ${secondWorker})`;
          expect(rows.map((row) => row.thread_id)).toEqual(
            machine === guest ? [laterWorker] : machine === otherOffice ? [secondWorker] : [],
          );
        }
        for (const gate of [firstGate, nextGate, gates(stopped, otherOffice.machine)])
          expect(queue.claim(gate)).toBeNull();
        expect(
          queue
            .list()
            .map((row) => [row.phaseId, row.attempt, row.status])
            .sort(),
        ).toEqual([
          ["first", 1, "completed"],
          ["next", 1, "completed"],
          ["stopped", 0, "stopped"],
        ]);

        yield* guest.message(worker, dependent);
        expect(yield* messages(dst.query)).toHaveLength(2);
        expect(yield* messages(src.query)).toHaveLength(0);
        for (const pendingReply of [...offline, ...directMessages, ...secondMessages]) {
          const createdAt = yield* dst.fixture.now;
          yield* dst.fixture.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(agentDeliveryStartId(pendingReply.id)),
            threadId: coordinator,
            message: {
              messageId: pendingReply.id,
              role: "user",
              text: pendingReply.text,
              attachments: [],
              ...(pendingReply.source ? { source: pendingReply.source } : {}),
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt,
          });
          for (const status of ["running", "stopped"] as const) {
            yield* dst.fixture.dispatch({
              type: "thread.session.set",
              threadId: coordinator,
              commandId: CommandId.make("synthetic-session-" + pendingReply.id + status),
              createdAt,
              session: {
                threadId: coordinator,
                status,
                providerName: "codex",
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: "full-access",
                activeTurnId: status === "running" ? TurnId.make("turn-" + pendingReply.id) : null,
                lastError: null,
                updatedAt: createdAt,
              },
            });
          }
        }
        const rolledBack = (yield* src.manage("rollback")).coordinatorMove;
        expect(rolledBack?.phase, rolledBack?.detail).toBe("rolled-back");
        expect(yield* dst.store.listForMove).toHaveLength(0);
        expect(Option.getOrThrow(yield* src.store.get(settled))).toMatchObject({
          state: transported.state,
          waitId,
          preservedMoveWaitId: waitId,
          inFlight: null,
          queuedSends: [],
        });
        yield* guest.message(worker, "Synthetic reply after return");
        expect(yield* messages(src.query)).toHaveLength(3);
        yield* guest.message(laterWorker, "Reply from agent placed at destination");
        expect(yield* messages(src.query, laterWorker)).toHaveLength(2);
        // A second origin occupies the returned checkout. It has an independent
        // coordinator and never acquires authority for the first Project's worker.
        const nextCoordinator = ThreadId.make("next-coordinator");
        yield* replacement.fixture.createThread(
          replacementProject,
          nextCoordinator,
          "Next coordinator",
        );
        yield* replacement.fixture.dispatch({
          type: "project.meta.update",
          projectId: replacementProject,
          commandId: CommandId.make("mark-next"),
          assistant: { coordinatorThreadId: nextCoordinator },
        });
        const nextMove = "replacement-move";
        const ready = (yield* replacement.manage("preflight", undefined, nextMove)).coordinatorMove;
        expect(ready?.ready, ready?.detail).toBe(true);
        const active = (yield* replacement.manage("move", ready?.approvalDigest, nextMove))
          .coordinatorMove;
        expect(active?.phase, active?.detail).toBe("active");
        const duplicate = makeRecord({
          threadId: laterWorker,
          machineId: firstOffice,
          peerProjectId: workerProject,
          homeProjectId: target,
          creatorThreadId: nextCoordinator,
        });
        expect((yield* Effect.result(dst.store.put(duplicate)))._tag).toBe("Failure");
        yield* guest.message(laterWorker, "Return reply after another origin reuses the checkout");
        expect(yield* messages(src.query, laterWorker)).toHaveLength(3);
        const wrongTarget = {
          ...reply,
          threadId: laterWorker,
          thread: nextCoordinator,
          message: "Wrong coordinator",
        };
        expect((yield* Effect.result(guest.send("target", wrongTarget, laterWorker)))._tag).toBe(
          "Failure",
        );
        const unrelated = Option.getOrThrow(yield* dst.query.getThreadDetailById(nextCoordinator));
        expect(
          unrelated.messages.filter((message) => message.source?.threadId === laterWorker),
        ).toHaveLength(0);
        // Even a duplicate historical route to the same peer is ambiguous. Do not
        // choose a receipt by insertion order when the durable routes disagree.
        yield* dst.sql`INSERT INTO project_move_receipts (project_id,peer_id,peer_project_id,move_id,role,phase) VALUES
          (${target},'origin',${origin},'stale-duplicate','target','rolled-back')`;
        yield* dst.sql`INSERT INTO project_move_agent_relays (home_project_id,move_id,worker_id,worker_project_id,thread_id)
          VALUES (${target},'stale-duplicate',${firstOffice},${workerProject},${laterWorker})`;
        expect((yield* Effect.result(guest.message(laterWorker, "Ambiguous callback")))._tag).toBe(
          "Failure",
        );
        expect(yield* messages(src.query, laterWorker)).toHaveLength(3);
      }),
    );
};

for (const [first, next] of [
  ["office-1", "office-2"],
  ["office-2", "office-1"],
] as const) {
  for (const awake of [true, false]) {
    it.live(
      `routes inherited workers and verifies ${first} then ${next} with the former home ${awake ? "awake and disconnected" : "asleep"}, then rolls back`,
      exerciseMove(first, next, awake),
    );
  }
}
