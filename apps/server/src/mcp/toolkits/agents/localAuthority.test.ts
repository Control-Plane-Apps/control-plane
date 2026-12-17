import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AgentMachines, type AgentMachinesShape } from "../../../agentMachines/AgentMachines.ts";
import { RemoteAgents, RemoteAgentsLive } from "../../../agentMachines/RemoteAgents.ts";
import { RemoteAgentStore } from "../../../agentMachines/RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  makeFakePeer,
  makePeerThread,
} from "../../../agentMachines/testFixtures.ts";
import { AgentLineage } from "../../../orchestration/agentLineage.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepository } from "../../../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import { makeProviderRegistryLayer } from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentCreateLockLive } from "../../../reach/placedManagerHost.ts";
import { AgentsToolkitHandlers } from "./handlers.ts";
import { AgentsToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const COORDINATOR_ID = ThreadId.make("coordinator");
const STANDING_ID = ThreadId.make("standing");
const CODEX = ProviderInstanceId.make("codex");
const LONG_AGO = "2026-08-20T00:00:00.000Z";

const homeThread = (
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell =>
  makePeerThread(id, { projectId: PROJECT_ID, runtimeMode: "full-access", ...overrides });
const defaultProject: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Acme",
  workspaceRoot: "/work/acme",
  defaultModelSelection: null,
  assistant: { coordinatorThreadId: COORDINATOR_ID },
  scripts: [],
  createdAt: LONG_AGO,
  updatedAt: LONG_AGO,
};
const miniCandidate = (load = 0, ineligibleReason: string | null = null) => ({
  id: "mini",
  label: "Mac Mini",
  ineligibleReason,
  capacity: {
    execution: { worker: true, manager: true, standing: true },
    machine: "Office-1",
    environmentId: "mini",
    expiresAt: 15000,
    headroom: 10 - load,
  },
});
for (const caller of [COORDINATOR_ID, STANDING_ID]) {
  describe(caller, () => {
    for (const revoke of ["reserve", "model", "workspace", "never"] as const) {
      it.effect(`revocation point: ${revoke}`, () =>
        Effect.gen(function* () {
          let project = defaultProject;
          let thread = homeThread(caller, { pinnedAt: caller === STANDING_ID ? LONG_AGO : null });
          const invalidate = () => {
            if (caller === COORDINATOR_ID)
              project = {
                ...project,
                assistant: { coordinatorThreadId: ThreadId.make("replacement") },
              };
            else thread = { ...thread, pinnedAt: null };
          };
          const peer = makeFakePeer();
          const machines = Layer.succeed(AgentMachines, {
            ...peer.service,
            placementInputs: () =>
              Effect.succeed({
                settings: {
                  mode: "single" as const,
                  singleMachineId: "mini",
                  localPreference: 50,
                  allowLocalFallback: false,
                  machines: {
                    mini: {
                      label: "Mac Mini",
                      baseUrl: "https://mini.example.test",
                      enabled: true,
                      preference: 50,
                    },
                  },
                },
                localOnly: false,
                candidates: [{ ...miniCandidate(), id: "local", label: "Home" }, miniCandidate()],
                peerProjectIds: new Map([["mini", "peer-project"]]),
              }),
            resolveModel: (...args) =>
              peer.service.resolveModel(...args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (revoke === "model") invalidate();
                  }),
                ),
              ),
            workspace: (...args) =>
              peer.service.workspace(...args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (revoke === "workspace") invalidate();
                  }),
                ),
              ),
          } satisfies AgentMachinesShape);
          const built = yield* Layer.build(
            RemoteAgentsLive.pipe(
              Layer.provide(SqlitePersistenceMemory),
              Layer.provideMerge(machines),
              Layer.provideMerge(MemoryRemoteAgentStore),
            ),
          );
          const store = Context.get(built, RemoteAgentStore);
          const remote = Context.get(built, RemoteAgents);
          let reserved = false;
          const dependencies = Layer.mergeAll(
            AgentCreateLockLive,
            Layer.succeed(RemoteAgents, {
              ...remote,
              reserve: (request) =>
                remote.reserve(request).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      reserved = true;
                      if (revoke === "reserve") invalidate();
                    }),
                  ),
                ),
            }),
            Layer.succeed(RemoteAgentStore, store),
            Layer.mock(ProjectionSnapshotQuery)({
              getThreadShellById: (id) =>
                Effect.succeed(
                  id === caller
                    ? Option.some(thread)
                    : id === COORDINATOR_ID
                      ? Option.some(homeThread(id))
                      : Option.none(),
                ),
              getProjectShellById: () => Effect.succeed(Option.some(project)),
            }),
            Layer.mock(ProjectionTurnRepository)({}),
            Layer.mock(ProjectionProjectRepository)({}),
            Layer.mock(ProjectionThreadMessageRepository)({}),
            Layer.mock(OrchestrationEngineService)({ readEvents: () => Stream.empty }),
            Layer.mock(AgentLineage)({}),
            makeProviderRegistryLayer([]),
            ServerSettings.layerTest(),
            NodeServices.layer,
          );
          const toolkit = yield* AgentsToolkit.pipe(
            Effect.provide(AgentsToolkitHandlers.pipe(Layer.provide(dependencies))),
          );
          const invocation: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("environment-1"),
            threadId: caller,
            providerSessionId: "provider-session-1",
            providerInstanceId: CODEX,
            capabilities: new Set(["agents"]),
            issuedAt: 1,
          };
          const result = yield* toolkit
            .handle("cp_agent_create", { title: "Review", message: "Review changes" })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provide(dependencies),
              Effect.exit,
            );
          expect(reserved, String(result)).toBe(true);
          expect(peer.commands.map((c) => c.type)).toEqual(
            revoke === "never"
              ? ["thread.create", "thread.turn.start"]
              : revoke === "workspace"
                ? ["thread.create"]
                : [],
          );
          expect(result._tag).toBe(revoke === "never" ? "Success" : "Failure");
        }),
      );
    }
  });
}
