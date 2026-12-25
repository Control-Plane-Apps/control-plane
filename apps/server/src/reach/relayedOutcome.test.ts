/** A worker's message to a coordinator that moved: worker machine, former home, new home. */
import type { ExecutionEnvironmentDescriptor } from "@cp/contracts";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { PeerError } from "../agentMachines/AgentMachineClient.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import * as ThreadBackgroundLiveness from "../orchestration/ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../orchestration/ThreadPlanProgress.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { make as makeReach, Reach, type ReachError } from "./Reach.ts";
import { makeReachBridge } from "./ReachBridge.ts";
import type { OutcomeInput, ReachRequest, ReachResponse } from "./reachProtocol.ts";
import { makeReachReceipts } from "./reachReceipts.ts";

const AT = "1970-01-01T00:00:00.000Z";
const WORKER = ThreadId.make("worker");

type Transport = (body: ReachRequest) => Effect.Effect<unknown, PeerError>;
const lost = Effect.fail(new PeerError({ kind: "timeout", detail: "No answer." }));

/** One server's reach, bridge and receipts, on its own database. */
const machine = (id: string, transport: Transport) =>
  Effect.gen(function* () {
    const layer = Layer.mock(AgentCompletionReactor)({ enqueueProject: () => Effect.void }).pipe(
      Layer.provideMerge(
        OrchestrationEngineLive.pipe(
          Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
          Layer.provide(ThreadBackgroundLiveness.layer),
          Layer.provide(ThreadPlanProgress.layer),
          Layer.provideMerge(OrchestrationProjectionPipelineLive),
          Layer.provide(OrchestrationEventStoreLive),
          Layer.provide(OrchestrationCommandReceiptRepositoryLive),
          Layer.provide(RepositoryIdentityResolver.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(AgentMachines)({
            linked: Effect.succeed([]),
            reach: (_machine, body) => transport(body as ReachRequest),
            healthOf: () => Effect.succeed({ status: "connected", detail: null, lastSeenAt: null }),
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make(id),
              label: id,
            } as ExecutionEnvironmentDescriptor),
          }),
        ),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: `cp-relay-${id}-` })),
      Layer.provideMerge(NodeServices.layer),
    );
    const context = yield* Layer.build(Layer.fresh(layer));
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* OrchestrationEngineService;
      const start = Effect.gen(function* () {
        const reach = yield* makeReach;
        const bridge = yield* makeReachBridge.pipe(Effect.provideService(Reach, reach));
        const receipts = makeReachReceipts(sql, (callerId, requestId) =>
          reach.unsettledSends.pipe(
            Effect.map((sends) =>
              sends.some((s) => s.relay?.callerId === callerId && s.relay.requestId === requestId),
            ),
          ),
        );
        return { reach, bridge, receipts };
      }).pipe(Effect.provideContext(context));
      const dispatch = (command: OrchestrationCommand) => engine.dispatch(command);
      return { sql, dispatch, start };
    }).pipe(Effect.provideContext(context));
  });

const overTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    const clock = yield* Effect.forkChild(
      TestClock.adjust("1 second").pipe(Effect.andThen(Effect.yieldNow), Effect.forever),
    );
    return yield* Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(clock)));
  });

const asResponse = (effect: Effect.Effect<unknown, ReachError>): Effect.Effect<ReachResponse> =>
  effect.pipe(
    Effect.match({
      onSuccess: (result) => ({ ok: true, result }) as const,
      onFailure: ({ detail, unsent, uncertain, open }) => ({
        ok: false as const,
        error: detail,
        ...(unsent ? { unsent } : {}),
        ...(uncertain ? { uncertain } : {}),
        ...(open ? { open } : {}),
      }),
    }),
  );

for (const { name, arrives, refused, restart, report } of [
  { name: "arrived", arrives: true, report: /it arrived\. Do not send it again/ },
  { name: "never arrived", arrives: false, report: /did not arrive and will not be delivered/ },
  {
    name: "was refused there",
    arrives: true,
    refused: true,
    report: /answered with an error: The coordinator is settled/,
  },
  {
    name: "arrived, and the former home restarted",
    arrives: true,
    restart: true,
    report: /it arrived\. Do not send it again/,
  },
])
  it.effect(`a relayed message whose answer was lost is reported once: it ${name}`, () =>
    Effect.gen(function* () {
      const message = { action: "message", message: "The draft is ready" };
      let linkDown = true;
      let delivered = 0;
      const newHome = yield* machine("new-home", () => lost);
      const target = yield* newHome.start;
      const toNewHome: Transport = (body) =>
        Effect.suspend(() => {
          if (body.op === "outcome")
            return linkDown
              ? lost
              : target.receipts.outcome("former-home", body.input as OutcomeInput).pipe(
                  Effect.orDie,
                  Effect.map((result) => ({ ok: true, result })),
                );
          if (!arrives) return lost;
          const run = Effect.sync((): ReachResponse => {
            if (refused) return { ok: false, error: "The coordinator is settled." };
            delivered++;
            return { ok: true, result: { threadId: "coordinator" } };
          });
          return target.receipts.once(body, run).pipe(Effect.andThen(lost));
        });
      const formerHome = yield* machine("former-home", toNewHome);
      let former = yield* formerHome.start;
      const relayed = (body: ReachRequest) =>
        former.receipts.once(
          body,
          asResponse(
            former.reach.call(
              { id: "new-home", label: "New home" },
              "agent.peerRelay",
              { original: body },
              { threadId: WORKER, threadTitle: "" },
              Schema.Unknown,
              { relay: { callerId: body.caller.environmentId, requestId: body.requestId } },
            ),
          ),
        );
      const office = yield* machine("office", (body) =>
        Effect.suspend((): Effect.Effect<unknown, PeerError> =>
          body.op === "outcome"
            ? former.receipts.outcome("office", body.input as OutcomeInput).pipe(
                Effect.orDie,
                Effect.map((result) => ({ ok: true, result })),
              )
            : relayed(body).pipe(
                Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => lost }),
              ),
        ),
      );
      const project = ProjectId.make("project");
      yield* office.dispatch({
        type: "project.create",
        commandId: CommandId.make("p"),
        projectId: project,
        title: "Project",
        workspaceRoot: "/tmp/relayed",
        createdAt: AT,
      });
      yield* office.dispatch({
        type: "thread.create",
        commandId: CommandId.make("t"),
        threadId: WORKER,
        projectId: project,
        title: "Worker",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: AT,
      });
      const worker = yield* office.start;
      const told = yield* overTime(
        worker.reach
          .call(
            { id: "former-home", label: "Former home" },
            "agent.peers",
            message,
            { threadId: WORKER, threadTitle: "Worker" },
            Schema.Unknown,
          )
          .pipe(Effect.asVoid, Effect.flip),
      );
      expect(told.uncertain).toBe(true);
      expect(told.detail).toContain("the outcome follows in this thread");
      const reports = office.sql<{ text: string }>`SELECT text FROM projection_thread_messages
        WHERE thread_id = ${WORKER}`.pipe(Effect.map((rows) => rows.map(({ text }) => text)));
      const pass = Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        yield* former.bridge.pollOnce;
        yield* worker.bridge.pollOnce;
      });
      yield* pass;
      yield* pass;
      // Nobody knows yet, so nobody says anything.
      expect(yield* reports).toEqual([]);
      if (restart) former = yield* formerHome.start;
      yield* pass;
      expect(yield* reports).toEqual([]);
      linkDown = false;
      yield* pass;
      yield* pass;
      yield* pass;
      expect(yield* reports).toEqual([expect.stringMatching(report)]);
      expect(delivered).toBe(arrives && !refused ? 1 : 0);
      expect(yield* worker.reach.unsettledSends).toEqual([]);
      expect(yield* former.reach.unsettledSends).toEqual([]);
    }).pipe(Effect.scoped),
  );
