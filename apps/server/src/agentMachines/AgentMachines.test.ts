import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as Path from "effect/Path";
import * as NodeCrypto from "node:crypto";
import {
  HostProcessEnvironment,
  HostProcessHomeDirectory,
  HostProcessPlatform,
} from "@cp/shared/hostProcess";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  AgentMachinesResult,
  CommandId,
  ThreadId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  TurnId,
  type OrchestrationProjectShell,
} from "@cp/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ClaudePlanChoiceStore } from "../claudePlans/choiceStore.ts";
import { CLAUDE_PLAN_PEER_PATH } from "../claudePlans/peer.ts";
import { LINK_SCOPE_DENIED_HEADER } from "./linkToken.ts";
import { LocalStallMeter } from "./linkLiveness.ts";
import { TurnoverReader, type TurnoverSnapshot } from "./turnoverReport.ts";
import { placeAgent } from "./placement.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AGENT_MACHINE_PROTOCOL_VERSION, freshPeerResources } from "./AgentMachineClient.ts";
import {
  AgentMachines,
  AgentMachinesLive,
  PeerHostResourcesReader,
  agentMachineSecretName,
} from "./AgentMachines.ts";
import { RemoteAgentRecord, RemoteAgentStore } from "./RemoteAgentStore.ts";
import {
  MemoryRemoteAgentStore,
  TEST_NOW,
  makePeerThread,
  makeRecord,
  peerProject,
} from "./testFixtures.ts";

const decodeMachineResult = Schema.decodeUnknownSync(AgentMachinesResult);
const JsonString = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonString);

const decodeRemoteAgentRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RemoteAgentRecord),
);

const MINI_URL = "http://100.101.102.103:4000";
const HOME_PROJECT_ID = ProjectId.make("home-project");

const homeProject: OrchestrationProjectShell = {
  ...peerProject,
  id: HOME_PROJECT_ID,
  workspaceRoot: "/work/acme",
  assistant: { coordinatorThreadId: "home-coordinator" as never },
};

const descriptorBody = (environmentId = "env-mini", label = "Mac Mini") => ({
  environmentId,
  label,
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.40",
  orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
  capabilities: {},
});

interface PeerState {
  offer?: { environmentId: string; expiresAt: number; headroom: number };
  descriptor: ReturnType<typeof descriptorBody>;
  projects: ReadonlyArray<OrchestrationProjectShell>;
  threads: ReadonlyArray<ReturnType<typeof makePeerThread>>;
  reachable: boolean;
  workspace: { root: string; branch: string; commit: string };
  idle: boolean;
  planStatus: 200 | 401 | 403;
  codexReady: boolean;
  boundHomeEnvironmentId: string | null;
  scopeDenied: boolean;
  shellDenied: boolean;
  tokenStatus: number;
  renewStatus: number;
  renewRefusal: string | null;
  renewed: number;
  /** When set, a renew request waits for it before answering. */
  renewGate: Deferred.Deferred<void> | null;
  /** The issuer renews but the answer is lost (connection reset) this many times. */
  dropRenewAnswers: number;
  renewSeen: Deferred.Deferred<void> | null;
  /** The shell answer takes this long; runs `onShell` when the request arrives. */
  shellDelayMs: number;
  onShell: (() => void) | null;
  /** The agent workspace route answers with this status. */
  workspaceStatus: number;
  /** The shell route is missing, as on an older build. */
  shellMissing: boolean;
}

/** One linked machine answering the routes the service uses; every request is recorded. */
const makePeer = (overrides: Partial<PeerState> = {}) => {
  const state: PeerState = {
    descriptor: descriptorBody(),
    projects: [peerProject],
    threads: [],
    reachable: true,
    workspace: { root: "/original", branch: "feature", commit: "a".repeat(40) },
    idle: true,
    planStatus: 403,
    codexReady: false,
    boundHomeEnvironmentId: "env-home",
    scopeDenied: false,
    shellDenied: false,
    shellMissing: false,
    tokenStatus: 200,
    renewStatus: 200,
    renewRefusal: null,
    renewed: 0,
    renewGate: null,
    dropRenewAnswers: 0,
    renewSeen: null,
    shellDelayMs: 0,
    onShell: null,
    workspaceStatus: 200,
    ...overrides,
  };
  const requests: Array<{
    method: string;
    path: string;
    authorization: string | undefined;
    body?: string;
  }> = [];
  const lostAnswer = { pending: (overrides.dropRenewAnswers ?? 0) > 0 };
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      requests.push({
        method: request.method,
        path: url.pathname,
        authorization: request.headers["authorization"],
        ...(request.body._tag === "Uint8Array"
          ? { body: new TextDecoder().decode(request.body.body) }
          : {}),
      });
      const answer = (status: number, body: unknown) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(encodeJson(body), {
              status,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      if (!state.reachable) return Effect.fail(new Error("connect ECONNREFUSED") as never);
      if (url.pathname === "/.well-known/t3/environment") return answer(200, state.descriptor);
      if (url.pathname === "/oauth/token") {
        return state.tokenStatus === 200
          ? answer(200, {
              access_token: "peer-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "Bearer",
              expires_in: 2_592_000,
              scope: "orchestration:read orchestration:operate",
            })
          : answer(state.tokenStatus, {
              _tag: "EnvironmentHttpUnauthorizedError",
              message: "no",
            });
      }
      if (url.pathname === CLAUDE_PLAN_PEER_PATH) {
        if (state.planStatus === 200) {
          return answer(200, { status: "needsSignIn", revision: 1, running: null });
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("Refused", {
              status: state.planStatus,
              headers: state.scopeDenied ? { [LINK_SCOPE_DENIED_HEADER]: "1" } : {},
            }),
          ),
        );
      }
      if (url.pathname === "/api/agent-machine/renew") {
        if (state.renewRefusal !== null) return answer(409, { error: state.renewRefusal });
        if (state.renewStatus !== 200) return answer(state.renewStatus, {});
        const respond = Effect.suspend(() => {
          if (state.dropRenewAnswers > 0) {
            state.dropRenewAnswers -= 1;
            // Renewed on the issuer; the answer never arrives. A retry gets the same token.
            if (state.renewed === 0) state.renewed = 1;
            return Effect.fail(new Error("socket hang up") as never);
          }
          if (state.renewed > 0 && lostAnswer.pending) {
            lostAnswer.pending = false;
            return answer(200, {
              access_token: `renewed-token-${state.renewed}`,
              token_type: "Bearer",
              expires_in: 2_592_000,
            });
          }
          state.renewed += 1;
          return answer(200, {
            access_token: `renewed-token-${state.renewed}`,
            token_type: "Bearer",
            expires_in: 2_592_000,
          });
        });
        const seen = state.renewSeen;
        const gate = state.renewGate;
        return (seen === null ? Effect.void : Deferred.succeed(seen, undefined)).pipe(
          Effect.andThen(gate === null ? Effect.void : Deferred.await(gate)),
          Effect.andThen(respond),
        );
      }
      if (url.pathname === "/api/agent-machine/retire") return answer(200, { revoked: true });
      if (url.pathname === "/api/orchestration/projects/peer-project/agents/remote-1/workspace") {
        return answer(state.workspaceStatus, { workspace: state.workspace, idle: state.idle });
      }
      if (
        state.codexReady &&
        url.pathname === "/api/orchestration/projects/peer-project/readiness"
      ) {
        const ready =
          url.searchParams.get("instanceId") === "codex" &&
          url.searchParams.get("model") === "gpt-6.3-astra";
        return answer(200, {
          checkout: true,
          provider: ready,
          ...(state.boundHomeEnvironmentId === null
            ? {}
            : { boundHomeEnvironmentId: state.boundHomeEnvironmentId }),
          capacity: {
            environmentId: "env-mini",
            machine: "Office-1",
            execution: { worker: true, manager: true, standing: true },
            expiresAt: 10000,
            headroom: 4,
          },
          gh: false,
          sentry: false,
          readReplica: false,
          eas: false,
          vercel: false,
          posthog: false,
          mcp: false,
          ...(ready ? { modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } } : {}),
        });
      }
      if (state.offer && url.pathname.endsWith("/readiness")) {
        return answer(200, {
          checkout: true,
          provider: true,
          gh: false,
          sentry: false,
          readReplica: false,
          eas: false,
          vercel: false,
          posthog: false,
          mcp: false,
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          capacity: state.offer,
        });
      }
      if (url.pathname === "/api/orchestration/shell") {
        if (state.shellMissing) return answer(404, { error: "Not Found" });
        if (state.shellDenied) {
          return answer(403, {
            _tag: "EnvironmentScopeRequiredError",
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "synthetic",
          });
        }
        state.onShell?.();
        return Effect.sleep(Duration.millis(state.shellDelayMs)).pipe(
          Effect.andThen(
            answer(200, {
              snapshotSequence: 1,
              projects: state.projects,
              threads: state.threads,
              updatedAt: TEST_NOW,
            }),
          ),
        );
      }
      return answer(404, {});
    }),
  );
  return { state, requests, layer };
};

interface HarnessInput {
  readonly turnover?: typeof TurnoverReader.Service;
  readonly additionalProjects?: readonly OrchestrationProjectShell[];
  readonly placement?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly peer?: ReturnType<typeof makePeer>;
  readonly homeProject?: OrchestrationProjectShell;
  readonly homeThreads?: ReadonlyArray<ReturnType<typeof makePeerThread>>;
  /** Replaces the local event-loop stall meter. */
  readonly stallMeter?: () => number;
}

const harness = (input: HarnessInput = {}) => {
  const peer = input.peer ?? makePeer();
  const live = input.turnover
    ? AgentMachinesLive.pipe(Layer.provide(Layer.succeed(TurnoverReader, input.turnover)))
    : AgentMachinesLive;
  const layer = live.pipe(
    Layer.provide(
      input.stallMeter ? Layer.succeed(LocalStallMeter, input.stallMeter) : Layer.empty,
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(Layer.succeed(HostProcessPlatform, "linux")),
    Layer.provide(Layer.succeed(HostProcessEnvironment, {})),
    Layer.provide(Layer.succeed(HostProcessHomeDirectory, "/synthetic-placement/home")),
    Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
    Layer.provideMerge(MemoryRemoteAgentStore),
    Layer.provideMerge(peer.layer),
    Layer.provideMerge(ServerSettings.layerTest(input.placement ?? {})),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed("env-home" as never),
        getDescriptor: Effect.succeed(descriptorBody("env-home", "This Mac") as never),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ProjectionSnapshotQuery)({
        getProjectShellById: () => Effect.succeedSome(input.homeProject ?? homeProject),
        getShellSnapshot: () =>
          Effect.succeed({
            snapshotSequence: 1,
            projects: [input.homeProject ?? homeProject, ...(input.additionalProjects ?? [])],
            threads: [...(input.homeThreads ?? [])],
            updatedAt: TEST_NOW,
          }),
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-agent-machines-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | AgentMachines
      | SqlClient.SqlClient
      | ServerConfig.ServerConfig
      | RemoteAgentStore
      | ServerSettings.ServerSettingsService
      | ServerSecretStore.ServerSecretStore
      | Path.Path
    >,
  ) => effect.pipe(Effect.provide(layer));
  return { peer, run };
};

const linkedMini = {
  agentPlacement: {
    machines: {
      "env-mini": { label: "Mac Mini", baseUrl: MINI_URL, enabled: true, preference: 50 as const },
    },
  },
};

/** Stores a token for the linked machine, as a link would have. */
const storeToken = (machineId = "env-mini", expiresAt = "2026-10-29T00:00:00.000Z") =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(
      agentMachineSecretName(machineId),
      new TextEncoder().encode(encodeJson({ token: "peer-token", expiresAt })),
    );
  });

describe("agentMachineSecretName", () => {
  it("encodes the peer-supplied id so it cannot name another file", () => {
    const name = agentMachineSecretName("../../etc/passwd");
    expect(name).toMatch(/^agent-machine-token-[A-Za-z0-9_-]+$/);
    expect(name).not.toContain("/");
    expect(name).not.toContain(".");
  });
});

describe("AgentMachines.manage link", () => {
  it.effect("exchanges the pairing link, stores the token and adds the machine", () => {
    const h = harness();
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const settings = yield* ServerSettings.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const result = yield* machines.manage({
          action: "link",
          pairingUrl: `${MINI_URL}/pair#token=ABC123`,
        });
        expect(result.linked).toEqual({ id: "env-mini", label: "Mac Mini" });
        expect(result.machines.map((machine) => [machine.id, machine.status])).toEqual([
          ["env-mini", "connected"],
        ]);
        const saved = (yield* settings.getSettings).agentPlacement.machines["env-mini"];
        expect(saved).toEqual({
          label: "Mac Mini",
          baseUrl: MINI_URL,
          enabled: true,
          preference: 50,
        });
        const stored = yield* secrets.get(agentMachineSecretName("env-mini"));
        expect(Option.isSome(stored)).toBe(true);
        // Renewed at once with the exchanged token, so the issuer tags it with this machine's id.
        expect(new TextDecoder().decode(Option.getOrThrow(stored))).toContain("renewed-token-1");
        expect(
          h.peer.requests.find((request) => request.path === "/api/agent-machine/renew")
            ?.authorization,
        ).toBe("Bearer peer-token");
        // The credential never reaches settings.
        const persisted = encodeJson(yield* settings.getSettings);
        expect(persisted).not.toContain("peer-token");
        expect(persisted).not.toContain("ABC123");
      }),
    );
  });

  it.effect("keeps a re-linked machine's enabled and preference", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          machines: {
            "env-mini": {
              label: "Mini (mine)",
              baseUrl: "http://old.example.ts.net",
              enabled: false,
              preference: 100,
            },
          },
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* machines.manage({ action: "link", pairingUrl: `${MINI_URL}/pair#token=ABC` });
        expect((yield* settings.getSettings).agentPlacement.machines["env-mini"]).toEqual({
          label: "Mini (mine)",
          baseUrl: MINI_URL,
          enabled: false,
          preference: 100,
        });
      }),
    );
  });

  it.effect("uses an address override when the link's address is not reachable from here", () => {
    const h = harness();
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* machines.manage({
          action: "link",
          pairingUrl: "http://127.0.0.1:1/pair#token=ABC",
          baseUrl: MINI_URL,
        });
        expect((yield* settings.getSettings).agentPlacement.machines["env-mini"]?.baseUrl).toBe(
          MINI_URL,
        );
      }),
    );
  });

  it.effect("refuses a link to this machine itself", () => {
    const h = harness({ peer: makePeer({ descriptor: descriptorBody("env-home", "This Mac") }) });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const failure = yield* Effect.flip(
          machines.manage({ action: "link", pairingUrl: `${MINI_URL}/pair#token=ABC` }),
        );
        expect(failure.detail).toContain("points at this machine");
        expect(h.peer.requests.some((r) => r.path === "/oauth/token")).toBe(false);
      }),
    );
  });

  it.effect("refuses plain http to a public address before any request", () => {
    const h = harness();
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const failure = yield* Effect.flip(
          machines.manage({ action: "link", pairingUrl: "http://example.com/pair#token=ABC" }),
        );
        expect(failure.detail).toContain("Use https");
        expect(h.peer.requests).toEqual([]);
      }),
    );
  });

  it.effect(
    "refuses a link with no token, and a peer that rejects it, leaving nothing behind",
    () => {
      const h = harness({ peer: makePeer({ tokenStatus: 401 }) });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          const settings = yield* ServerSettings.ServerSettingsService;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const noToken = yield* Effect.flip(
            machines.manage({ action: "link", pairingUrl: `${MINI_URL}/pair` }),
          );
          expect(noToken.detail).toContain("not a valid pairing link");
          const rejected = yield* Effect.flip(
            machines.manage({ action: "link", pairingUrl: `${MINI_URL}/pair#token=ABC` }),
          );
          expect(rejected.detail).toBeTruthy();
          expect((yield* settings.getSettings).agentPlacement.machines).toEqual({});
          expect(Option.isNone(yield* secrets.get(agentMachineSecretName("env-mini")))).toBe(true);
        }),
      );
    },
  );
});

describe("AgentMachines.manage unlink and check", () => {
  it.effect("unlink removes the entry and token and marks that machine's agents lost", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const settings = yield* ServerSettings.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const store = yield* RemoteAgentStore;
        yield* storeToken();
        yield* store.put(makeRecord({ threadId: "a", machineId: "env-mini" }));
        yield* store.put(makeRecord({ threadId: "b", machineId: "other" }));
        const result = yield* machines.manage({ action: "unlink", id: "env-mini" });
        expect(result.machines).toEqual([]);
        expect((yield* settings.getSettings).agentPlacement.machines).toEqual({});
        expect(Option.isNone(yield* secrets.get(agentMachineSecretName("env-mini")))).toBe(true);
        expect(Option.getOrThrow(yield* store.get("a")).state).toBe("lost");
        expect(Option.getOrThrow(yield* store.get("b")).state).toBe("open");
      }),
    );
  });

  it.effect("isolates two clients checking the same peer and clears completed activity", () =>
    Effect.gen(function* () {
      const latestTurn = {
        turnId: TurnId.make("active"),
        state: "running",
        requestedAt: TEST_NOW,
        startedAt: TEST_NOW,
        completedAt: null,
        assistantMessageId: null,
      } as const;
      const other = {
        ...peerProject,
        id: ProjectId.make("other-peer"),
        title: "Other",
        workspaceRoot: "/peer/other",
      };
      const peer = makePeer({
        projects: [peerProject, other],
        threads: [
          makePeerThread("first", { latestTurn }),
          makePeerThread("second", { latestTurn, projectId: other.id }),
        ],
      });
      const check = (project: OrchestrationProjectShell) =>
        harness({ peer, placement: linkedMini, homeProject: project }).run(
          Effect.gen(function* () {
            yield* storeToken();
            const service = yield* AgentMachines;
            const result = yield* service.manage({ action: "check" });
            return result.machines[0]?.activity;
          }),
        );
      const secondHome = { ...other, id: ProjectId.make("second-home") };
      const first = yield* check(homeProject);
      const second = yield* check(secondHome);
      expect(first?.agents).toMatchObject([{ projectId: HOME_PROJECT_ID, threadId: "first" }]);
      expect(second?.agents).toMatchObject([{ projectId: secondHome.id, threadId: "second" }]);
      expect(first?.availableBytes).toBeUndefined();
      peer.state.threads = peer.state.threads.filter((thread) => thread.id !== "first");
      expect((yield* check(homeProject))?.agents).toEqual([]);
      expect((yield* check(secondHome))?.agents).toMatchObject([{ threadId: "second" }]);
      peer.state.projects = [];
      expect(yield* check(homeProject)).toBeUndefined();
      expect(yield* check(secondHome)).toBeUndefined();
      peer.state.projects = [peerProject, other];
      peer.state.reachable = false;
      expect(yield* check(homeProject)).toBeUndefined();
      expect(yield* check(secondHome)).toBeUndefined();
    }),
  );

  it.effect("fleet reads leave placement health and cached shells alone", () => {
    const peer = makePeer({ projects: [], threads: [] });
    return harness({ peer, placement: linkedMini }).run(
      Effect.gen(function* () {
        yield* storeToken();
        const service = yield* AgentMachines;
        const id = "env-mini";
        const before = yield* service.healthOf(id);
        yield* service.shell(id, { telemetry: true });
        expect(service.cachedShell?.(id)).toBeUndefined();
        expect(yield* service.healthOf(id)).toEqual(before);
        peer.state.reachable = false;
        yield* Effect.exit(service.shell(id, { telemetry: true }));
        expect(yield* service.healthOf(id)).toEqual(before);
      }),
    );
  });

  it.effect(
    "reports peer host resources from statusOf even when the peer has zero matching Projects",
    () =>
      Effect.gen(function* () {
        const peer = makePeer({ projects: [], threads: [] });
        const requestedProjects: Array<
          ReadonlyArray<{ projectId: string; peerProjectId: string }>
        > = [];
        const sample = {
          sampledAt: DAY_MS - 1_000,
          cpuUtilization: 0.37,
          cpuCount: 16,
          availableMemoryBytes: 24 * 1024 ** 3,
          totalMemoryBytes: 64 * 1024 ** 3,
          diskAvailableBytes: 300 * 1024 ** 3,
          diskIoBytesPerSecond: 14_680_064,
          memoryTight: false,
        };
        const resourcesLayer = Layer.succeed(
          PeerHostResourcesReader,
          (_baseUrl, _token, projects = []) => {
            requestedProjects.push(projects);
            return Effect.succeed(freshPeerResources(sample, DAY_MS, projects));
          },
        );

        const result = yield* harness({ peer, placement: linkedMini })
          .run(
            Effect.gen(function* () {
              yield* TestClock.setTime(DAY_MS);
              yield* storeToken();
              const service = yield* AgentMachines;
              return yield* service.manage({ action: "check" });
            }),
          )
          .pipe(Effect.provide(resourcesLayer));

        expect(requestedProjects).toEqual([[]]);
        const machine = result.machines[0];
        expect(machine?.status).toBe("connected");
        expect(machine?.matchedProjectCount).toBe(0);
        expect(machine?.activity).toMatchObject({
          agents: [],
          availableBytes: 24 * 1024 ** 3,
          totalMemoryBytes: 64 * 1024 ** 3,
          cpuCount: 16,
          cpuUtilization: 0.37,
          diskAvailableBytes: 300 * 1024 ** 3,
          diskIoBytesPerSecond: 14_680_064,
          memoryTight: false,
          resourcesSampledAt: DAY_MS - 1_000,
        });
      }),
  );

  it.effect(
    "preserves newer client activity when a slower turnover read finishes after recovery",
    () =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const peer = makePeer();
        const h = harness({
          placement: linkedMini,
          peer,
          turnover: {
            read: ({ asOf }) =>
              asOf === DAY_MS
                ? Deferred.succeed(reading, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(undefined),
                  )
                : Effect.succeed(undefined),
          },
        });
        yield* h.run(
          Effect.gen(function* () {
            yield* TestClock.setTime(DAY_MS);
            yield* storeToken();
            const machines = yield* AgentMachines;
            const check = machines
              .manage({ action: "check" })
              .pipe(Effect.map((result) => result.machines[0]));
            const slow = yield* Effect.forkChild(check);
            yield* Deferred.await(reading);
            peer.state.reachable = false;
            // One failed check is not an outage.
            expect((yield* check)?.status).toBe("connected");
            yield* TestClock.adjust("200 millis");
            const recoveredAt = iso(DAY_MS + 200);
            peer.state.reachable = true;
            peer.state.threads = [
              makePeerThread("new-worker", {
                updatedAt: recoveredAt,
                latestTurn: {
                  turnId: TurnId.make("new-turn"),
                  state: "running",
                  requestedAt: recoveredAt,
                  startedAt: recoveredAt,
                  completedAt: null,
                  assistantMessageId: null,
                },
              }),
            ];
            expect((yield* check)?.activity).toMatchObject({
              reportedAt: recoveredAt,
              agents: [{ threadId: "new-worker" }],
            });
            yield* Deferred.succeed(release, undefined);
            expect((yield* Fiber.join(slow))?.activity).toMatchObject({
              reportedAt: iso(DAY_MS),
              agents: [],
            });
            expect(machines.cachedShell?.("env-mini")?.threads.map((thread) => thread.id)).toEqual([
              "new-worker",
            ]);
            peer.state.reachable = false;
            // One failed check is not an outage.
            expect(yield* check).toMatchObject({
              status: "connected",
              lastReportedAt: recoveredAt,
            });
            yield* TestClock.adjust("3 seconds");
            yield* check;
            yield* TestClock.adjust("3 seconds");
            expect(yield* check).toMatchObject({ status: "offline", lastReportedAt: recoveredAt });
          }),
        );
      }),
  );

  it.effect("checks disabled peers in single mode and retains only the last report offline", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          mode: "single",
          singleMachineId: "local",
          machines: {
            "env-mini": { ...linkedMini.agentPlacement.machines["env-mini"], enabled: false },
            "env-studio": {
              label: "Studio",
              baseUrl: "http://studio.ts.net",
              enabled: true,
              preference: 50,
            },
          },
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const service = yield* AgentMachines;
        yield* storeToken();
        const check = service.manage({ action: "check" });
        yield* TestClock.setTime(DAY_MS);
        const first = (yield* check).machines;
        expect(first.map((machine) => machine.id).sort()).toEqual(["env-mini", "env-studio"]);
        expect(
          first.find((machine) => machine.id === "env-studio")?.lastReportedAt,
        ).toBeUndefined();
        expect(first.find((machine) => machine.id === "env-mini")?.activity?.reportedAt).toBe(
          iso(DAY_MS),
        );
        yield* TestClock.adjust("1 day");
        const fresh = (yield* check).machines.find((machine) => machine.id === "env-mini");
        expect(fresh?.activity?.reportedAt).toBe(iso(2 * DAY_MS));
        yield* TestClock.adjust("1 day");
        yield* service.shell("env-mini", { fresh: true });
        h.peer.state.reachable = false;
        for (let miss = 0; miss < 2; miss++) {
          yield* check;
          yield* TestClock.adjust("3 seconds");
        }
        const offline = (yield* check).machines.find((machine) => machine.id === "env-mini");
        expect(offline).toMatchObject({ status: "offline", lastReportedAt: iso(2 * DAY_MS) });
        expect(offline?.activity).toBeUndefined();
      }),
    );
  });

  it.effect("a relink with a refused shell cannot inherit the previous report", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const service = yield* AgentMachines;
        yield* storeToken();
        const first = yield* service.manage({ action: "check" });
        expect(first.machines[0]?.activity).toBeDefined();
        h.peer.state.shellDenied = true;
        const result = yield* service.manage({
          action: "link",
          pairingUrl: `${MINI_URL}/pair#token=ABC`,
        });
        const replacement = result.machines[0];
        expect(replacement?.status).toBe("needs-relink");
        expect(replacement?.lastReportedAt).toBeUndefined();
        expect(replacement?.activity).toBeUndefined();
      }),
    );
  });

  it.effect("retains both matched Projects when their turnover journals reuse event IDs", () => {
    const otherHome = {
      ...homeProject,
      id: ProjectId.make("second"),
      title: "Second",
      workspaceRoot: "/home/second",
    };
    const otherPeer = {
      ...peerProject,
      id: ProjectId.make("other-peer"),
      title: "Second",
      workspaceRoot: "/peer/second",
    };
    function events(projectId: string, destinationId: string, delay: number) {
      const source = {
        projectId,
        destinationId,
        owner: "manager",
        assignmentId: "job",
        phaseId: "first",
        attempt: 1,
        decisionId: "one",
      };
      const next = { ...source, phaseId: "second", decisionId: "two" };
      return {
        rows: [
          { ...source, receipts: [] },
          { ...next, receipts: [] },
        ],
        completion: {
          ...source,
          eventId: "done",
          delivery: "original",
          completedAt: iso(DAY_MS - 5000),
          next,
        },
        start: {
          ...next,
          eventId: "start",
          delivery: "original",
          completionId: "done",
          kind: "native-start",
          startedAt: iso(DAY_MS - 5000 + delay),
        },
      } as const;
    }
    const first = events(HOME_PROJECT_ID, "env-mini", 100);
    const second = events(otherHome.id, "env-mini", 300);
    const foreign = events(HOME_PROJECT_ID, "elsewhere", 700);
    const all = [first, second, foreign];
    let starts = [second.start];
    const h = harness({
      placement: linkedMini,
      additionalProjects: [otherHome],
      peer: makePeer({ projects: [peerProject, otherPeer] }),
      turnover: {
        read: () =>
          Effect.succeed({
            destinationId: "env-mini",
            sampledAt: DAY_MS,
            owners: [
              { projectId: HOME_PROJECT_ID, peerProjectId: peerProject.id, owner: "manager" },
              { projectId: otherHome.id, peerProjectId: otherPeer.id, owner: "manager" },
            ],
            rows: all.flatMap((entry) => entry.rows),
            completions: all.map((entry) => entry.completion),
            starts,
          }),
      },
    });
    return h.run(
      Effect.gen(function* () {
        yield* TestClock.setTime(DAY_MS);
        yield* storeToken();
        const machines = yield* AgentMachines;
        const check = machines
          .manage({ action: "check" })
          .pipe(
            Effect.map((result) => decodeMachineResult(result).machines[0]?.activity?.turnover),
          );
        expect(yield* check).toMatchObject([
          { projectId: HOME_PROJECT_ID, state: "unknown" },
          { projectId: otherHome.id, state: "started", elapsedMs: 300 },
        ]);
        starts = [foreign.start, second.start, first.start];
        expect(yield* check).toMatchObject([
          { projectId: HOME_PROJECT_ID, state: "started", elapsedMs: 100, duplicateReceipts: 0 },
          { projectId: otherHome.id, state: "started", elapsedMs: 300, duplicateReceipts: 0 },
        ]);
      }),
    );
  });

  it.effect("reports turnover only from the matched destination's fresh journal", () => {
    const project = { projectId: HOME_PROJECT_ID, peerProjectId: peerProject.id };
    const source = {
      projectId: HOME_PROJECT_ID,
      owner: "lead",
      assignmentId: "build",
      phaseId: "compile",
      attempt: 1,
      decisionId: "one",
      destinationId: "env-mini",
    };
    const next = { ...source, phaseId: "verify", decisionId: "two" };
    const completion = {
      ...source,
      eventId: "completion",
      delivery: "original",
      completedAt: iso(DAY_MS - 2500),
      next,
    } as const;
    const start = {
      ...next,
      eventId: "start",
      delivery: "original",
      completionId: completion.eventId,
      kind: "native-start",
      startedAt: iso(DAY_MS - 500),
    } as const;
    const snapshot: TurnoverSnapshot = {
      destinationId: source.destinationId,
      sampledAt: DAY_MS,
      owners: [{ ...project, owner: source.owner }],
      rows: [
        { ...source, receipts: [] },
        { ...next, receipts: [] },
      ],
      completions: [
        completion,
        { ...completion, eventId: "foreign", projectId: "another" },
        { ...completion, eventId: "old", owner: "former" },
        { ...completion, eventId: "elsewhere", destinationId: "other" },
      ],
      starts: [],
    };
    let current: TurnoverSnapshot | undefined = snapshot;
    const requests: unknown[] = [];
    const h = harness({
      placement: linkedMini,
      turnover: {
        read(query) {
          requests.push(query);
          return current ? Effect.succeed(current) : Effect.fail("unavailable");
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        yield* TestClock.setTime(DAY_MS);
        yield* storeToken();
        const machines = yield* AgentMachines;
        const check = machines
          .manage({ action: "check" })
          .pipe(Effect.map((result) => decodeMachineResult(result).machines[0]?.activity));
        expect((yield* check)?.turnover).toMatchObject([
          { state: "unknown", assignmentId: "build" },
        ]);
        expect(requests).toEqual([
          { destinationId: "env-mini", projects: [project], asOf: DAY_MS },
        ]);
        current = { ...snapshot, starts: [start] };
        expect((yield* check)?.turnover).toEqual([
          {
            projectId: HOME_PROJECT_ID,
            owner: "lead",
            assignmentId: "build",
            phaseId: "compile",
            attempt: 1,
            completedAt: completion.completedAt,
            state: "started",
            startedAt: start.startedAt,
            elapsedMs: 2000,
            delayedReceipts: 0,
            duplicateReceipts: 0,
          },
        ]);
        for (const mismatch of [
          { destinationId: "elsewhere" },
          { projectId: "another" },
          { owner: "former" },
          { decisionId: "wrong" },
          { assignmentId: "wrong" },
          { phaseId: "wrong" },
          { attempt: 2 },
          { completionId: "different" },
        ]) {
          current = { ...snapshot, starts: [{ ...start, ...mismatch }] };
          expect((yield* check)?.turnover).toMatchObject([{ state: "unknown" }]);
        }
        for (const invalid of [
          { ...snapshot, destinationId: "elsewhere" },
          { ...snapshot, owners: [{ ...project, peerProjectId: "wrong", owner: source.owner }] },
          { ...snapshot, sampledAt: DAY_MS - 60001 },
          { ...snapshot, sampledAt: DAY_MS + 1 },
          { ...snapshot, starts: [{ ...start, startedAt: iso(DAY_MS + 1) }] },
          undefined,
        ]) {
          current = invalid;
          expect(yield* check).toEqual({ agents: [], reportedAt: iso(DAY_MS) });
        }
        const reads = requests.length;
        h.peer.state.projects = [];
        expect(yield* check).toBeUndefined();
        expect(requests).toHaveLength(reads);
      }),
    );
  });

  it.effect("check reports a connected machine with its token expiry and matched Projects", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken("env-mini", "2026-10-29T00:00:00.000Z");
        const { machines: statuses } = yield* machines.manage({ action: "check" });
        expect(statuses).toEqual([
          {
            id: "env-mini",
            status: "connected",
            tokenExpiresAt: "2026-10-29T00:00:00.000Z",
            lastReportedAt: expect.any(String),
            activity: { reportedAt: expect.any(String), agents: [] },
            matchedProjectCount: 1,
            projectCount: 1,
          },
        ]);
      }),
    );
  });

  it.effect(
    "requires a fresh matching branch, commit, root and idle origin to release one sleep hold",
    () => {
      const peer = makePeer({ threads: [makePeerThread("remote-1")] });
      const h = harness({ placement: linkedMini, peer });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          const store = yield* RemoteAgentStore;
          yield* storeToken();
          const checkpoint = { ...peer.state.workspace };
          const record = makeRecord({
            machineId: "env-mini",
            workspaceCheckpoint: checkpoint,
            waitId: "first",
          });
          yield* store.put(record);
          const release = machines.manage({
            action: "resume",
            threadId: record.threadId,
            waitId: "first",
          });
          for (const changed of [
            { branch: "main" },
            { commit: "b".repeat(40) },
            { root: "/other" },
          ]) {
            peer.state.workspace = { ...checkpoint, ...changed };
            expect((yield* Effect.result(release))._tag).toBe("Failure");
          }
          peer.state.workspace = checkpoint;
          peer.state.idle = false;
          expect((yield* Effect.result(release))._tag).toBe("Failure");
          peer.state.idle = true;
          const ready = yield* machines.manage({ action: "check" });
          expect(ready.waitingAgents?.[0]).toMatchObject({ branch: "feature", canResume: true });
          yield* release;
          yield* release;
          expect(Option.getOrThrow(yield* store.get(record.threadId))).toMatchObject({
            waitId: null,
            resumeCheckpoint: checkpoint,
          });
          yield* store.put({ ...record, waitId: "second" });
          expect((yield* Effect.result(release))._tag).toBe("Failure");
          expect(Option.getOrThrow(yield* store.get(record.threadId)).waitId).toBe("second");
        }),
      );
    },
  );

  it.effect("refresh clears verified holds and lists only agents that can still resume", () => {
    const peer = makePeer({
      threads: [
        makePeerThread("remote-1"),
        makePeerThread("settled-1", { settledAt: TEST_NOW, settledOverride: "settled" }),
      ],
    });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const store = yield* RemoteAgentStore;
        yield* storeToken();
        const checkpoint = { ...peer.state.workspace };
        const waitId = "remote-1:2026-12-18T20:07:00.000Z";
        const held = makeRecord({ machineId: "env-mini", workspaceCheckpoint: checkpoint, waitId });
        // A removed machine and a finished thread have nothing left to resume.
        const removed = makeRecord({ threadId: "gone-1", machineId: "env-nickpc", waitId: "w" });
        const finished = makeRecord({ threadId: "done-1", machineId: "env-mini", waitId: "w" });
        // A settled thread wakes on a follow-up, so its manual hold stays listed.
        const settled = makeRecord({ threadId: "settled-1", machineId: "env-mini", waitId: "w" });
        yield* store.put(removed);
        yield* store.put(finished);
        yield* store.put(settled);

        // A failed check names the failure instead of asking to wake the machine.
        yield* store.put(held);
        peer.state.workspaceStatus = 404;
        const failed = (yield* machines.manage({ action: "check" })).waitingAgents;
        expect(failed?.map((agent) => agent.threadId).sort()).toEqual(["remote-1", "settled-1"]);
        expect(failed?.find((agent) => agent.threadId === "remote-1")?.detail).toContain(
          "Could not check Mac Mini",
        );
        expect(Option.getOrThrow(yield* store.get("remote-1")).waitId).toBe(waitId);

        peer.state.workspaceStatus = 200;
        const refreshed = yield* machines.manage({ action: "check" });
        expect(refreshed.waitingAgents?.map((agent) => agent.threadId)).toEqual(["settled-1"]);
        expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
          waitId: null,
          lastResumedWaitId: waitId,
          resumeCheckpoint: checkpoint,
        });
      }),
    );
  });

  it.effect("dismisses a held agent unless a result, Stop or handoff is outstanding", () => {
    const peer = makePeer({ threads: [makePeerThread("remote-1")], idle: false });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const store = yield* RemoteAgentStore;
        yield* storeToken();
        const waitId = "remote-1:1796240311000";
        const held = makeRecord({
          machineId: "env-mini",
          waitId,
          inFlight: null,
          queuedSends: [
            { messageId: "queued", text: "Finish.", replyTo: "coordinator", queuedAt: TEST_NOW },
          ],
        });
        const dismiss = machines.manage({ action: "dismiss", threadId: "remote-1", waitId });
        const outstanding = {
          messageId: "m",
          replyTo: "coordinator",
          sentAt: TEST_NOW,
          baselineTurnId: null,
          suppressed: false,
        };
        const queuedResult = {
          messageId: "cp-remote-send:remote-1:result:push-1",
          text: "Result for the manager.",
          replyTo: "coordinator",
          queuedAt: TEST_NOW,
        };
        for (const blocked of [
          { ...held, stoppingAt: TEST_NOW },
          { ...held, inFlight: outstanding },
          { ...held, queuedSends: [...held.queuedSends, queuedResult] },
        ]) {
          yield* store.put(blocked);
          expect((yield* Effect.result(dismiss))._tag).toBe("Failure");
          expect(Option.getOrThrow(yield* store.get("remote-1")).state).toBe("open");
        }
        yield* store.put(held);
        expect(
          (yield* Effect.result(
            machines.manage({ action: "dismiss", threadId: "remote-1", waitId: "other" }),
          ))._tag,
        ).toBe("Failure");
        const after = yield* dismiss;
        expect(after.waitingAgents).toEqual([]);
        // The bridge tells the queued sender before dropping the message.
        expect(Option.getOrThrow(yield* store.get("remote-1"))).toMatchObject({
          state: "lost",
          waitId: null,
          queuedSends: held.queuedSends,
        });
      }),
    );
  });

  const ordinarySend = {
    messageId: "ordinary",
    text: "Continue",
    replyTo: "coordinator",
    queuedAt: TEST_NOW,
  };
  const managedSend = { ...ordinarySend, messageId: "managed", managedOneOff: true };

  it.effect("blocks moves for managers and workers with pending managed sends", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          machines: {
            ...linkedMini.agentPlacement.machines,
            target: {
              ...linkedMini.agentPlacement.machines["env-mini"],
              baseUrl: "http://100.101.102.103:4001",
            },
          },
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const store = yield* RemoteAgentStore;
        yield* storeToken();
        yield* storeToken("target");
        const waitId = "manager-wait";
        const manager = makeRecord({
          machineId: "env-mini",
          manager: true,
          workspaceCheckpoint: { ...h.peer.state.workspace },
          waitId,
        });
        const threadId = manager.threadId;
        h.peer.state.threads = [makePeerThread(threadId)];
        for (const phase of [
          null,
          "prepared",
          "fencing",
          "fenced",
          "recovering",
          "committed",
        ] as const) {
          const record = {
            ...manager,
            machineId: phase === "committed" ? "target" : manager.machineId,
            handoff: phase
              ? {
                  phase,
                  waitId,
                  destinationId: "target",
                  projectId: "target-project",
                  sourceKey: "source-key",
                  destinationKey: "destination-key",
                  sourceRoot: "/source",
                  targetRoot: "/target",
                  branch: "feature",
                  commit: "a".repeat(40),
                  digest: "digest",
                  createdAt: TEST_NOW,
                }
              : null,
          };
          yield* store.put(record);
          const status = (yield* machines.manage({ action: "check" })).waitingAgents?.[0];
          expect(status).toMatchObject({ destinations: [], canResume: phase === null });
          expect(status?.activationDestination).toBeUndefined();
          expect(status?.recoveryLabel).toBeUndefined();
          const before = h.peer.requests.length;
          const move = machines.manage({
            action: "resume",
            threadId,
            waitId,
            destinationId: "target",
          });
          expect(yield* Effect.result(move)).toMatchObject({
            _tag: "Failure",
            failure: { detail: expect.stringContaining("Managers") },
          });
          if (phase) {
            const recover = machines.manage({ action: "recoverHandoff", threadId, waitId });
            expect((yield* Effect.result(recover))._tag).toBe("Failure");
          }
          expect(h.peer.requests).toHaveLength(before);
          expect(Option.getOrThrow(yield* store.get(threadId))).toEqual(record);

          const worker = { ...record, manager: false, queuedSends: [ordinarySend, managedSend] };
          yield* store.put(worker);
          const waiting = (yield* machines.manage({ action: "check" })).waitingAgents?.[0];
          expect(waiting).toMatchObject({ destinations: [], canResume: phase !== "committed" });
          expect(waiting?.activationDestination).toBeUndefined();
          const requestCount = h.peer.requests.length;
          expect(yield* Effect.result(move)).toMatchObject({
            _tag: "Failure",
            failure: { detail: expect.stringContaining("queued manager messages") },
          });
          expect(h.peer.requests).toHaveLength(requestCount);
          expect(Option.getOrThrow(yield* store.get(threadId))).toEqual(worker);
          if (!phase) {
            yield* machines.manage({ action: "resume", threadId, waitId });
            expect(Option.getOrThrow(yield* store.get(threadId))).toMatchObject({
              machineId: "env-mini",
              waitId: null,
              queuedSends: worker.queuedSends,
            });
          }
        }
        yield* store.put(manager);
        yield* machines.manage({ action: "resume", threadId, waitId });
        expect(Option.getOrThrow(yield* store.get(threadId))).toMatchObject({
          manager: true,
          machineId: "env-mini",
          waitId: null,
          resumeCheckpoint: manager.workspaceCheckpoint,
        });
      }),
    );
  });

  for (const scenario of [
    "pre-fence cancel",
    "post-fence recover",
    "changed destination before activation",
    "retry create and activation",
    "late text",
    "a late message",
    "late text on a second move",
    "late text missing from an older first attempt",
  ] as const)
    it.effect(`recovers a handoff after ${scenario}`, () => {
      const identity = {
        canonicalKey: "fixture/acme",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://example.test/fixture/acme",
        },
      };
      const project = { ...homeProject, repositoryIdentity: identity };
      const otherProject = { ...peerProject, repositoryIdentity: identity };
      const commandIds: string[] = [];
      const tid = "remote-1";
      const waitId = "handoff-1";
      const shell = makePeerThread(tid);
      let sourceReachable = true;
      let targetReachable = true;
      let targetChanged = false;
      let releaseBlocked = scenario === "changed destination before activation";
      let activated = false;
      let hold:
        | {
            waitId: string;
            releaseHash: string;
            machineId: string;
            projectId: string;
            transcript: string;
            replacementHash: string;
          }
        | undefined;
      let sourceHash: string | undefined;
      let fenceWait = waitId;
      let fenced = false;
      let created = false;
      // Late scenarios store more on the original after the move first read it and before the fence.
      const isLate = scenario.includes("late ");
      const secondMove = scenario === "late text on a second move";
      const olderAttempt = scenario === "late text missing from an older first attempt";
      let arrived = false;
      let createdMode: string | undefined;
      const lateUpdatedAt = "2026-01-01T00:00:09.000Z";
      const answer = (id: string, text: string) => ({
        id,
        role: "assistant",
        text,
        turnId: null,
        streaming: false,
        createdAt: TEST_NOW,
        updatedAt: TEST_NOW,
      });
      const sourceMessages = () => {
        if (!isLate)
          return [answer("original-answer", "discarded" + "x".repeat(24_000) + "original answer")];
        if (!arrived) return [answer("original-answer", "first half")];
        return scenario === "a late message"
          ? [answer("original-answer", "first half"), answer("late-answer", "second answer")]
          : [answer("original-answer", "first half, second half")];
      };
      const lateTranscript =
        (secondMove ? "user: earlier task\nassistant: earlier answer\n" : "") +
        (scenario === "a late message"
          ? "assistant: first half\nassistant: second answer"
          : "assistant: first half, second half");
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((req, url) => {
          const to = url.port === "4001";
          if ((to && !targetReachable) || (!to && !sourceReachable))
            return Effect.fail(new Error("offline") as never);
          const respond = (body: unknown) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response(encodeJson(body), { headers: { "content-type": "application/json" } }),
              ),
            );
          if (url.pathname.includes(".well-known"))
            return respond(descriptorBody(to ? "target" : "env-mini"));
          if (url.pathname.endsWith("/shell"))
            return respond({
              snapshotSequence: 1,
              projects: [otherProject],
              threads:
                to && !created
                  ? []
                  : [{ ...shell, archivedAt: to && !activated ? TEST_NOW : null }],
              updatedAt: TEST_NOW,
            });
          if (url.pathname.endsWith("/handoff-workspace"))
            return respond({
              heldHandoff: true,
              reusableHandoff: true,
              root: to ? "/target" : "/source",
              branch: "feature",
              commit: "a".repeat(40),
              digest: (to && targetChanged ? "a" : "f").repeat(64),
            });
          if (url.pathname.endsWith("/workspace")) {
            if (scenario === "pre-fence cancel" && sourceReachable && !to) {
              sourceReachable = false;
              return Effect.fail(new Error("source offline") as never);
            }
            if (isLate && !to) arrived = true;
            return respond({ workspace: null, idle: true });
          }
          if (url.pathname.endsWith("/readiness"))
            return respond({
              checkout: true,
              provider: true,
              gh: false,
              sentry: false,
              readReplica: false,
              eas: false,
              vercel: false,
              posthog: false,
              mcp: false,
              modelSelection: shell.modelSelection,
            });
          if (
            !to &&
            fenced &&
            req.method === "GET" &&
            (url.pathname.includes("/threads/") || url.searchParams.get("waitId") !== fenceWait)
          )
            return Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response(null, { status: 404 })),
            );
          if (url.pathname.includes("/threads/") || url.pathname.endsWith("/handoff"))
            return respond({
              snapshotSequence: 1,
              thread: {
                ...shell,
                archivedAt: (to ? created && !activated : fenced) ? TEST_NOW : null,
                deletedAt: null,
                messages: to ? [] : sourceMessages(),
                updatedAt: !to && arrived ? lateUpdatedAt : shell.updatedAt,
                interactionMode: !to && arrived ? "plan" : shell.interactionMode,
                checkpoints: [],
                activities:
                  to && hold
                    ? [
                        {
                          id: `cp-handoff-hold:${hold.waitId}`,
                          tone: "info",
                          kind: "agent.handoff.held",
                          summary: "Held",
                          createdAt: TEST_NOW,
                          turnId: null,
                          payload: hold,
                        },
                      ]
                    : [
                        ...(!to && secondMove
                          ? [
                              {
                                id: "cp-handoff-hold:earlier-move",
                                tone: "info",
                                kind: "agent.handoff.held",
                                summary: "Held",
                                createdAt: TEST_NOW,
                                turnId: null,
                                payload: {
                                  waitId: "earlier-move",
                                  transcript: "user: earlier task\nassistant: earlier answer",
                                },
                              },
                            ]
                          : []),
                        ...(!to && fenced
                          ? [
                              {
                                id: `cp-handoff-fence:${fenceWait}`,
                                tone: "info",
                                kind: "agent.handoff.fenced",
                                summary: "Moved",
                                createdAt: TEST_NOW,
                                turnId: null,
                                payload: { waitId: fenceWait, releaseHash: sourceHash },
                              },
                            ]
                          : []),
                      ],
              },
            });
          if (url.pathname.endsWith("/handoff-dispatch") && req.body._tag === "Uint8Array") {
            const cmd = JSON.parse(new TextDecoder().decode(req.body.body)) as {
              type: string;
              commandId: string;
              interactionMode?: string;
              replaceHolds?: { waitId: string; key: string }[];
              handoff?: { releaseHash: string; waitId: string };
              handoffHold?: typeof hold;
              handoffRelease?: { role: string; key: string };
            };
            commandIds.push(cmd.commandId);
            if (cmd.type === "thread.archive") {
              fenced = true;
              fenceWait = cmd.handoff!.waitId;
              sourceHash = cmd.handoff?.releaseHash;
            }
            if (cmd.type === "thread.create" && !created) {
              created = true;
              hold = cmd.handoffHold;
              createdMode = cmd.interactionMode;
              expect(hold?.waitId).toBe(waitId);
              expect(hold?.projectId).toBe(project.id);
              if (olderAttempt) hold = { ...hold!, transcript: "assistant: first half" };
              if (isLate) return Effect.fail(new Error("lost acknowledgement") as never);
              expect(hold?.transcript).toHaveLength(24_000);
              expect(hold?.transcript.endsWith("original answer")).toBe(true);
              expect(hold?.transcript).not.toContain("discarded");
              expect(hold?.releaseHash).toMatch(/^[0-9a-f]{64}$/);
              return Effect.fail(new Error("lost acknowledgement") as never);
            }
            if (cmd.type === "thread.create" && hold && hold.waitId !== cmd.handoffHold?.waitId) {
              expect(fenced).toBe(true);
              const proof = cmd.replaceHolds?.find((p) => p.waitId === hold?.waitId);
              expect(NodeCrypto.createHash("sha256").update(proof!.key).digest("hex")).toBe(
                hold.replacementHash,
              );
              expect(hold.replacementHash).not.toBe(hold.releaseHash);
              hold = cmd.handoffHold;
            }
            if (cmd.type === "thread.unarchive") {
              if (cmd.handoffRelease?.role === "source") fenced = false;
              else if (!activated) {
                if (releaseBlocked) return Effect.fail(new Error("unavailable") as never);
                activated = true;
                return Effect.fail(new Error("lost activation acknowledgement") as never);
              }
            }
            return respond({ sequence: 3 });
          }
          return respond({});
        }),
      );
      const peer = { ...makePeer(), layer: http };
      const h = harness({
        peer,
        homeProject: project,
        placement: {
          agentPlacement: {
            machines: {
              ...linkedMini.agentPlacement.machines,
              target: {
                ...linkedMini.agentPlacement.machines["env-mini"],
                baseUrl: "http://100.101.102.103:4001",
              },
            },
          },
        },
      });
      return h.run(
        Effect.gen(function* () {
          yield* storeToken();
          yield* storeToken("target");
          const machines = yield* AgentMachines;
          const store = yield* RemoteAgentStore;
          yield* store.put(
            makeRecord({
              machineId: "env-mini",
              homeProjectId: project.id,
              queuedSends: [ordinarySend],
              waitId,
              workspacePosition: { root: "/source", branch: "feature", commit: "a".repeat(40) },
            }),
          );
          const move = machines.manage({
            action: "resume",
            threadId: tid,
            waitId,
            destinationId: "target",
          });
          expect((yield* Effect.result(move))._tag).toBe("Failure");
          const get = store.get(tid).pipe(Effect.map(Option.getOrThrow));
          const recover = machines.manage({ action: "recoverHandoff", threadId: tid, waitId });
          if (scenario === "pre-fence cancel") {
            expect((yield* get).handoff?.phase).toBe("prepared");
            expect((yield* Effect.result(recover))._tag).toBe("Failure");
            sourceReachable = true;
            targetReachable = false;
            yield* recover;
            expect((yield* get).handoff).toBeNull();
            expect((yield* get).waitId).not.toBe(waitId);
            expect(commandIds).toEqual([]);
            return;
          }
          expect((yield* get).handoff?.phase).toBe("fenced");
          expect(fenced).toBe(true);
          expect(created).toBe(true);
          expect(activated).toBe(false);
          if (olderAttempt) {
            // The destination kept the short text, so the retry is refused and recovery still works.
            expect((yield* Effect.result(move))._tag).toBe("Failure");
            expect((yield* get).handoff?.phase).toBe("fenced");
            yield* recover;
            expect(fenced).toBe(false);
            const recovered = yield* get;
            expect(recovered.handoff).toBeNull();
            yield* Effect.result(
              machines.manage({
                action: "resume",
                threadId: tid,
                waitId: recovered.waitId!,
                destinationId: "target",
              }),
            );
            expect(hold?.waitId).toBe(recovered.waitId);
            expect(hold?.transcript).toBe(lateTranscript);
            expect((yield* get).handoff?.phase).toBe("committed");
            return;
          }
          if (isLate) {
            expect(hold?.transcript).toBe(lateTranscript);
            expect(createdMode).toBe("plan");
          }
          if (scenario === "post-fence recover") {
            targetReachable = false;
            yield* recover;
            expect(fenced).toBe(false);
            expect(activated).toBe(false);
            expect((yield* get).machineId).toBe("env-mini");
            expect((yield* get).handoff).toBeNull();
            expect((yield* Effect.result(move))._tag).toBe("Failure");
            const recovered = yield* get;
            expect(recovered.abandonedHolds).toHaveLength(1);
            targetReachable = true;
            // Rebuild the home service with only the serialized recovery record.
            yield* h.run(
              Effect.gen(function* () {
                yield* storeToken();
                yield* storeToken("target");
                const freshStore = yield* RemoteAgentStore;
                const restored = yield* decodeRemoteAgentRecord(encodeJson(recovered));
                yield* freshStore.put(restored);
                const fresh = yield* AgentMachines;
                const retry = fresh.manage({
                  action: "resume",
                  threadId: tid,
                  waitId: recovered.waitId!,
                  destinationId: "target",
                });
                expect((yield* Effect.result(retry))._tag).toBe("Failure");
                expect(Option.getOrThrow(yield* freshStore.get(tid)).handoff?.phase).toBe(
                  "committed",
                );
                yield* retry;
                yield* retry;
                expect(Option.getOrThrow(yield* freshStore.get(tid))).toMatchObject({
                  machineId: "target",
                  lastResumedWaitId: recovered.waitId,
                  abandonedHolds: [],
                });
                expect(fenced).toBe(true);
                expect(activated).toBe(true);
              }),
            );
            return;
          }
          expect((yield* Effect.result(move))._tag).toBe("Failure");
          expect((yield* get).handoff?.phase).toBe("committed");
          expect((yield* get).machineId).toBe("target");
          expect((yield* Effect.result(recover))._tag).toBe("Failure");
          sourceReachable = false;
          if (scenario === "changed destination before activation") {
            targetChanged = true;
            releaseBlocked = false;
            const beforeRetry = commandIds.length;
            expect((yield* Effect.result(move))._tag).toBe("Failure");
            expect(commandIds).toHaveLength(beforeRetry);
            expect(activated).toBe(false);
            expect((yield* get).handoff?.phase).toBe("committed");
            targetChanged = false;
            // Delivery of the release succeeds; its response is lost.
            expect((yield* Effect.result(move))._tag).toBe("Failure");
            yield* move;
            expect((yield* get).handoff).toBeNull();
            return;
          }
          yield* move;
          yield* move;
          expect((yield* get).waitId).toBeNull();
          expect((yield* get).lastResumedWaitId).toBe(waitId);
          expect((yield* get).handoffContext).toBeNull();
          expect((yield* get).queuedSends).toEqual([ordinarySend]);
          expect(commandIds).toEqual([
            `cp-handoff-fence:${waitId}:${isLate ? lateUpdatedAt : shell.updatedAt}`,
            `cp-handoff-create:${waitId}`,
            `cp-handoff-create:${waitId}`,
            `cp-handoff-release:destination:${waitId}`,
            `cp-handoff-release:destination:${waitId}`,
          ]);
        }),
      );
    });

  it.effect("check reports an unreachable machine as offline once the link is judged down", () => {
    const h = harness({ placement: linkedMini, peer: makePeer({ reachable: false }) });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const status = machines
          .manage({ action: "check" })
          .pipe(Effect.map(({ machines: statuses }) => statuses[0]));
        // After a home restart nothing is recorded: one timeout is not an outage.
        expect(yield* status).toMatchObject({ id: "env-mini", status: "connected" });
        yield* TestClock.adjust("3 seconds");
        yield* status;
        yield* TestClock.adjust("3 seconds");
        expect(yield* status).toMatchObject({ id: "env-mini", status: "offline" });
      }),
    );
  });

  it.effect("check reports a machine with no stored token as needing a new link", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const { machines: statuses } = yield* machines.manage({ action: "check" });
        expect(statuses[0]).toMatchObject({ id: "env-mini", status: "needs-relink" });
        expect(h.peer.requests.some((r) => r.path === "/api/orchestration/shell")).toBe(false);
      }),
    );
  });

  it.effect("check reports a different server at the address, and never sends it the token", () => {
    const h = harness({
      placement: linkedMini,
      peer: makePeer({ descriptor: descriptorBody("env-impostor", "Not the Mini") }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const { machines: statuses } = yield* machines.manage({ action: "check" });
        expect(statuses[0]).toMatchObject({ id: "env-mini", status: "wrong-environment" });
        expect(h.peer.requests.filter((r) => r.authorization !== undefined)).toEqual([]);
      }),
    );
  });

  it.effect("rechecks manager support before sending a create to a downgraded peer", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        h.peer.state.descriptor.capabilities = { remoteManagerV1: true };
        yield* machines.shell("env-mini");
        h.peer.state.descriptor.capabilities = {};
        const thread = makePeerThread("manager");
        const failure = yield* Effect.flip(
          machines.dispatch(
            "env-mini",
            {
              type: "thread.create",
              commandId: CommandId.make("cp-agent-create:coordinator:1"),
              threadId: thread.id,
              projectId: thread.projectId,
              title: thread.title,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              branch: null,
              worktreePath: null,
              createdAt: thread.createdAt,
            },
            undefined,
            {
              machineId: "env-home",
              projectId: HOME_PROJECT_ID,
              creatorThreadId: ThreadId.make("coordinator"),
            },
          ),
        );
        expect(failure.kind).toBe("incompatible");
        expect(h.peer.requests.some((r) => r.path.includes("remote-manager-create"))).toBe(false);
      }),
    );
  });

  it.effect("check counts Projects with no match on the machine", () => {
    const h = harness({ placement: linkedMini, peer: makePeer({ projects: [] }) });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const { machines: statuses } = yield* machines.manage({ action: "check" });
        expect(statuses[0]).toMatchObject({ matchedProjectCount: 0, projectCount: 1 });
      }),
    );
  });
});

describe("AgentMachines link liveness", () => {
  /**
   * One fresh shell read given five seconds of test time once the peer has the
   * request. `stallMs` is how long this machine's event loop blocks meanwhile.
   */
  const pollShell = (peer: ReturnType<typeof makePeer>, stall?: { ms: number; per: number }) =>
    Effect.gen(function* () {
      const machines = yield* AgentMachines;
      const arrived = yield* Deferred.make<void>();
      peer.state.onShell = () => {
        if (stall) stall.ms += stall.per;
        Deferred.doneUnsafe(arrived, Effect.void);
      };
      const fiber = yield* machines
        .shell("env-mini", { fresh: true })
        .pipe(Effect.result, Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(arrived), Fiber.await(fiber));
      yield* TestClock.adjust(Duration.seconds(5));
      const outcome = yield* Fiber.join(fiber);
      return outcome._tag === "Success" ? "answered" : outcome.failure.kind;
    });
  const linkState = Effect.gen(function* () {
    const machines = yield* AgentMachines;
    return {
      reachable: yield* machines.isReachable("env-mini"),
      status: (yield* machines.healthOf("env-mini")).status,
    };
  });

  it.effect("keeps a healthy peer up while this machine stalls past the call timeout", () => {
    // The home's event loop blocks for 3.5 s during every read, so every read times out.
    const stall = { ms: 0, per: 3_500 };
    const peer = makePeer({ shellDelayMs: 4_000 });
    const h = harness({ placement: linkedMini, peer, stallMeter: () => stall.ms });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        const outcomes: Array<string> = [];
        const states: Array<{ reachable: boolean; status: string }> = [];
        for (let poll = 0; poll < 10; poll++) {
          outcomes.push(yield* pollShell(peer, stall));
          states.push(yield* linkState);
        }
        expect(outcomes.every((outcome) => outcome === "timeout")).toBe(true);
        expect(states.filter((state) => !state.reachable)).toHaveLength(0);
        expect(states.filter((state) => state.status === "offline")).toHaveLength(0);
      }),
    );
  });

  it.effect("rides out a slow peer that misses fewer reads in a row than the threshold", () => {
    const peer = makePeer({ shellDelayMs: 4_000 });
    const h = harness({ placement: linkedMini, peer, stallMeter: () => 0 });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        const states: Array<{ reachable: boolean; status: string }> = [];
        for (let round = 0; round < 5; round++) {
          peer.state.shellDelayMs = 4_000;
          expect(yield* pollShell(peer)).toBe("timeout");
          states.push(yield* linkState);
          expect(yield* pollShell(peer)).toBe("timeout");
          states.push(yield* linkState);
          peer.state.shellDelayMs = 2_000;
          expect(yield* pollShell(peer)).toBe("answered");
          states.push(yield* linkState);
        }
        expect(states.filter((state) => !state.reachable)).toHaveLength(0);
        expect(states.at(-1)?.status).toBe("connected");
      }),
    );
  });

  it.effect("judges an unreachable peer down after three misses and up after two answers", () => {
    const peer = makePeer({ reachable: false });
    const h = harness({ placement: linkedMini, peer, stallMeter: () => 0 });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        const down: Array<boolean> = [];
        for (let miss = 0; miss < 3; miss++) {
          expect(yield* pollShell(peer)).toBe("unreachable");
          down.push(!(yield* linkState).reachable);
        }
        expect(down).toEqual([false, false, true]);
        expect((yield* linkState).status).toBe("offline");
        peer.state.reachable = true;
        expect(yield* pollShell(peer)).toBe("answered");
        expect((yield* linkState).reachable).toBe(false);
        expect(yield* pollShell(peer)).toBe("answered");
        expect(yield* linkState).toEqual({ reachable: true, status: "connected" });
      }),
    );
  });

  it.effect("shows a peer that refuses the shell route and stops treating it as reachable", () => {
    const peer = makePeer({ shellMissing: true });
    const h = harness({ placement: linkedMini, peer, stallMeter: () => 0 });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        expect(yield* pollShell(peer)).toBe("rejected");
        expect(yield* linkState).toEqual({ reachable: false, status: "incompatible" });
        peer.state.shellMissing = false;
        expect(yield* pollShell(peer)).toBe("answered");
        expect(yield* linkState).toEqual({ reachable: true, status: "connected" });
      }),
    );
  });

  it.effect("still judges a silent peer down when this machine is not stalled", () => {
    const peer = makePeer({ shellDelayMs: 60_000 });
    const h = harness({ placement: linkedMini, peer, stallMeter: () => 0 });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        for (let miss = 0; miss < 3; miss++) expect(yield* pollShell(peer)).toBe("timeout");
        expect(yield* linkState).toEqual({ reachable: false, status: "offline" });
      }),
    );
  });
});

describe("AgentMachines.placementInputs", () => {
  const project = { id: HOME_PROJECT_ID, title: "Acme", workspaceRoot: "/work/acme" };

  const planHarness = (overrides: Partial<PeerState>) =>
    harness({
      placement: {
        claudePlanOwnerEnvironmentId: EnvironmentId.make("env-home"),
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ codexReady: true, ...overrides }),
    });

  const syncPlan = Effect.gen(function* () {
    const machines = yield* AgentMachines;
    if (!machines.syncClaudePlans) throw new Error("Missing plan sync");
    yield* machines.syncClaudePlans;
  });

  const seedAndSyncPlan = Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const db = new ClaudePlanChoiceStore(
      (yield* Path.Path).join(stateDir, "claude-plan-choices.sqlite"),
    );
    try {
      db.set("env-home", "claudeAgent", 0, "work", "1".repeat(64));
      yield* syncPlan;
      return db.receipt("env-home", "env-mini", "claudeAgent", "projects", 1);
    } finally {
      db.close();
    }
  });

  const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" };
  const placeCodex = Effect.gen(function* () {
    const machines = yield* AgentMachines;
    const requested = "Mac Mini";
    const inputs = yield* machines.placementInputs({ ...project, baseModel: codex }, { requested });
    const decision = placeAgent({ ...inputs, requested });
    if (decision.kind === "placed") {
      const id = inputs.peerProjectIds.get(decision.machineId);
      if (!id) throw new Error("Expected a matched remote Project");
      expect(yield* machines.resolveModel(decision.machineId, id, codex, undefined)).toEqual(codex);
    }
    return decision;
  });

  for (const [scenario, planStatus, receipt, health] of [
    ["a plan-only refusal", 403, "waiting", "unknown"],
    ["Claude needs sign-in", 200, "needsSignIn", "unknown"],
  ] as const) {
    it.effect("places and resolves Codex from a cold cache after " + scenario, () => {
      const h = planHarness({ planStatus });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          yield* storeToken();
          expect((yield* machines.healthOf("env-mini")).status).toBe("unknown");
          expect(yield* seedAndSyncPlan).toBe(receipt);
          expect((yield* machines.healthOf("env-mini")).status).toBe(health);
          expect(yield* placeCodex).toMatchObject({ kind: "placed", machineId: "env-mini" });
          expect(h.peer.requests.map((r) => r.path)).toEqual([
            "/.well-known/t3/environment",
            // The global choice goes out under both legacy roles for older peers.
            CLAUDE_PLAN_PEER_PATH,
            CLAUDE_PLAN_PEER_PATH,
            "/api/orchestration/shell",
            // Placement and the subsequent model resolution each verify readiness.
            "/api/orchestration/projects/peer-project/readiness",
            "/api/orchestration/projects/peer-project/readiness",
          ]);
          expect((yield* machines.healthOf("env-mini")).status).toBe("connected");
        }),
      );
    });
  }

  it.effect("keeps a refused shell blocked across successful Claude sign-in receipts", () => {
    const h = planHarness({ planStatus: 200 });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        yield* machines.shell("env-mini");
        h.peer.state.shellDenied = true;
        expect((yield* Effect.result(machines.shell("env-mini", { fresh: true })))._tag).toBe(
          "Failure",
        );
        expect(yield* seedAndSyncPlan).toBe("needsSignIn");
        expect((yield* machines.healthOf("env-mini")).status).toBe("needs-relink");
        expect((yield* placeCodex).kind).toBe("rejected");
        h.peer.state.shellDenied = false;
        yield* machines.shell("env-mini", { fresh: true });
        expect((yield* placeCodex).kind).toBe("placed");
      }),
    );
  });

  for (const [reason, overrides, status] of [
    ["wrong identity", { descriptor: descriptorBody("other") }, "wrong-environment"],
    // A miss or two is not yet an outage: the link is judged down after three in a row.
    ["offline peer", { reachable: false }, "unknown"],
    ["missing link", {}, "needs-relink"],
    ["invalid token", { planStatus: 401 }, "needs-relink"],
    ["invalid link scopes", { scopeDenied: true }, "needs-relink"],
    ["shell refusal", { shellDenied: true }, "needs-relink"],
  ] as const) {
    it.effect("rejects placement after plan sync with " + reason, () => {
      const h = planHarness(overrides);
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          if (reason !== "missing link") yield* storeToken();
          expect(yield* seedAndSyncPlan).toBe("waiting");
          expect((yield* placeCodex).kind).toBe("rejected");
          expect((yield* machines.healthOf("env-mini")).status).toBe(status);
          const shells = () => h.peer.requests.filter((r) => r.path === "/api/orchestration/shell");
          expect(shells()).toHaveLength(reason === "shell refusal" ? 1 : 0);
          if (reason === "shell refusal") {
            yield* syncPlan;
            expect(h.peer.requests.filter((r) => r.path === CLAUDE_PLAN_PEER_PATH)).toHaveLength(4);
            expect((yield* machines.healthOf("env-mini")).status).toBe("needs-relink");
            expect((yield* placeCodex).kind).toBe("rejected");
            expect(shells()).toHaveLength(1);
          }
        }),
      );
    });
  }

  it.effect("stays local without probing when every agent runs here", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        expect(inputs.localOnly).toBe(true);
        expect(inputs.candidates.map((candidate) => candidate.id)).toEqual(["local"]);
        expect(h.peer.requests).toEqual([]);
      }),
    );
  });

  it.effect("skips coordinator Projects only for managers and refuses untagged manager links", () =>
    Effect.gen(function* () {
      const bare = { ...peerProject, assistant: null };
      const owned = { ...peerProject, id: ProjectId.make("owned") };
      for (const projects of [[peerProject], [bare], [owned, bare]]) {
        const h = planHarness({
          projects,
          descriptor: { ...descriptorBody(), capabilities: { remoteManagerV1: true } },
        });
        yield* h.run(
          Effect.gen(function* () {
            const machines = yield* AgentMachines;
            const select = (manager: boolean, requested?: string, localReady = true) =>
              Effect.gen(function* () {
                const inputs = yield* machines.placementInputs(
                  { ...project, manager, baseModel: codex },
                  { requested },
                );
                const candidates = inputs.candidates.map((candidate) =>
                  candidate.id === "local" && localReady
                    ? {
                        ...candidate,
                        ineligibleReason: null,
                        capacity: {
                          environmentId: "env-home",
                          machine: "Mac16,1",
                          execution: { worker: true, manager: true, standing: true },
                          managerCapable: true,
                          expiresAt: 10000,
                          headroom: 1,
                        },
                      }
                    : candidate,
                );
                return placeAgent({ ...inputs, candidates, manager, requested });
              });
            yield* storeToken();
            expect(yield* select(true)).toMatchObject({ machineId: "local" });
            expect(yield* select(true, "env-mini")).toMatchObject({ kind: "rejected" });
            yield* storeIssuedToken(0);
            if (projects[0] === peerProject) {
              expect(yield* select(true)).toMatchObject({ machineId: "local" });
              expect(yield* select(true, "env-mini")).toMatchObject({ kind: "rejected" });
              expect(yield* select(false)).toMatchObject({ machineId: "env-mini" });
            } else {
              expect(yield* select(true)).toMatchObject({ machineId: "env-mini" });
              expect(yield* select(true, "env-mini")).toMatchObject({ machineId: "env-mini" });
              // The linked peer has four times the local headroom. A renewed or legacy
              // link must prove the same home on each manager placement.
              for (const proof of ["env-unrelated", null]) {
                h.peer.state.boundHomeEnvironmentId = proof;
                expect(yield* select(true)).toMatchObject({ machineId: "local" });
                expect(yield* select(true, "env-mini")).toMatchObject({ kind: "rejected" });
                expect(yield* select(true, undefined, false)).toMatchObject({ kind: "rejected" });
                // Workers still see both Projects when the title is ambiguous.
                if (projects.length === 1)
                  expect(yield* select(false)).toMatchObject({ machineId: "env-mini" });
              }
            }
          }),
        );
      }
    }),
  );

  it.effect("refreshes remote manager support even while the identity is cached", () => {
    const h = harness({
      placement: {
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ codexReady: true, projects: [{ ...peerProject, assistant: null }] }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        for (const supported of [false, true, false]) {
          h.peer.state.descriptor.capabilities = supported ? { remoteManagerV1: true } : {};
          const inputs = yield* machines.placementInputs(
            {
              ...project,
              manager: true,
              baseModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" },
            },
            { requested: undefined },
          );
          expect(inputs.candidates.find((c) => c.id === "env-mini")?.capacity?.managerCapable).toBe(
            supported,
          );
        }
      }),
    );
  });

  it.effect("accepts only the authenticated matching peer's own capacity", () => {
    const h = harness({
      placement: {
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ offer: { environmentId: "env-mini", expiresAt: 10000, headroom: 4 } }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const inputs = () =>
          machines.placementInputs(
            { ...project, baseModel: { instanceId: "codex" as never, model: "gpt-5.4" } },
            { requested: undefined },
          );
        const remote = (yield* inputs()).candidates.find((c) => c.id === "env-mini");
        expect(remote).toMatchObject({ ineligibleReason: null, capacity: h.peer.state.offer });
        expect(h.peer.requests.find((r) => r.path.endsWith("/readiness"))?.authorization).toBe(
          "Bearer peer-token",
        );
        h.peer.state.offer = { environmentId: "wrong", expiresAt: 10000, headroom: 9 };
        expect((yield* inputs()).candidates.find((c) => c.id === "env-mini")).toMatchObject({
          ineligibleReason: "wrong capacity controller",
          capacity: null,
        });
      }),
    );
  });

  it.effect("balanced matching cannot substitute a busy thread count for missing readiness", () => {
    const busy = makePeerThread("busy", {
      session: {
        threadId: "busy" as never,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: TEST_NOW,
      },
    });
    const h = harness({
      placement: {
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ threads: [busy, makePeerThread("idle")] }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const store = yield* RemoteAgentStore;
        yield* storeToken();
        // A placement this home made a moment ago that the peer does not show yet.
        yield* store.put(
          makeRecord({ threadId: "just-placed", machineId: "env-mini", createdAt: TEST_NOW }),
        );
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        const mini = inputs.candidates.find((candidate) => candidate.id === "env-mini");
        expect(mini).toMatchObject({ label: "Mac Mini", capacity: null });
        expect(mini?.ineligibleReason).toContain("verify Project readiness");
        expect(inputs.peerProjectIds.get("env-mini")).toBe(peerProject.id);
        expect(inputs.candidates[0]).toMatchObject({ id: "local", capacity: null });
      }),
    );
  });

  it.effect(
    "uses only the active coordinator move's verified source checkout for duplicate Projects",
    () => {
      const twin = { ...peerProject, id: ProjectId.make("twin"), workspaceRoot: "/other/acme" };
      const h = planHarness({ projects: [twin, peerProject] });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          const sql = yield* SqlClient.SqlClient;
          yield* storeToken();
          const resolvePeer = machines
            .placementInputs(project, { requested: undefined })
            .pipe(Effect.map((inputs) => inputs.peerProjectIds.get("env-mini")));
          expect(yield* resolvePeer).toBeUndefined();
          const requirements = encodeJson({
            checkoutSelection: {
              sourceProjectId: peerProject.id,
              sourceRoot: peerProject.workspaceRoot,
              destinationProjectId: project.id,
              destinationRoot: project.workspaceRoot,
            },
          });
          yield* sql`INSERT INTO project_move_receipts
            (project_id,move_id,peer_id,peer_project_id,role,phase,requirements)
            VALUES (${project.id},'move','env-mini',${twin.id},'target','active',${requirements})`;
          expect(yield* resolvePeer).toBe(peerProject.id);
          yield* sql`UPDATE project_move_receipts SET requirements=json_set(requirements,
            '$.checkoutSelection.sourceRoot','/stale/acme')`;
          expect(yield* resolvePeer).toBeUndefined();
          yield* sql`UPDATE project_move_receipts SET requirements=${requirements},peer_id='other'`;
          expect(yield* resolvePeer).toBeUndefined();
          yield* sql`UPDATE project_move_receipts SET peer_id='env-mini',phase='rolled-back'`;
          expect(yield* resolvePeer).toBeUndefined();
        }),
      );
    },
  );

  it.effect("marks a machine without the Project ineligible, with the reason", () => {
    const h = harness({
      placement: {
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ projects: [] }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        expect(inputs.candidates.find((c) => c.id === "env-mini")?.ineligibleReason).toContain(
          "no matching Project for Acme",
        );
        expect(inputs.peerProjectIds.size).toBe(0);
      }),
    );
  });

  it.effect("marks an unreachable machine ineligible instead of failing", () => {
    const h = harness({
      placement: {
        agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
      },
      peer: makePeer({ reachable: false }),
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        expect(inputs.candidates.find((c) => c.id === "env-mini")?.ineligibleReason).not.toBeNull();
        expect(inputs.candidates[0]?.ineligibleReason).not.toBeNull();
      }),
    );
  });

  it.effect("keeps an older linked machine ineligible when readiness cannot be verified", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          ...linkedMini.agentPlacement,
          mode: "priority",
          machineOrder: ["env-mini"],
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        yield* storeToken();
        const machines = yield* AgentMachines;
        const inputs = yield* machines.placementInputs(
          { ...project, baseModel: makePeerThread("synthetic").modelSelection },
          { requested: undefined },
        );
        expect(
          inputs.candidates.find((entry) => entry.id === "env-mini")?.ineligibleReason,
        ).toContain("verify Project readiness");
        expect(
          h.peer.requests.find((entry) => entry.path.endsWith("/readiness"))?.authorization,
        ).toBe("Bearer peer-token");
      }),
    );
  });

  it.effect("uses the Project order to select which enabled machines to probe", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          mode: "priority",
          machineOrder: ["env-mini", "local"],
          projectMachineOrders: { [HOME_PROJECT_ID]: ["local"] },
          machines: linkedMini.agentPlacement.machines,
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        expect(inputs.settings.machineOrder).toEqual(["local"]);
        expect(inputs.candidates.map((candidate) => candidate.id)).toEqual(["local"]);
        expect(h.peer.requests).toEqual([]);
      }),
    );
  });

  it.effect("single mode probes only the chosen machine, and skips disabled ones", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          mode: "single",
          singleMachineId: "env-mini",
          machines: {
            ...linkedMini.agentPlacement.machines,
            "env-studio": {
              label: "Studio",
              baseUrl: "http://studio.ts.net",
              enabled: false,
              preference: 50,
            },
          },
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const inputs = yield* machines.placementInputs(project, { requested: undefined });
        expect(inputs.candidates.map((candidate) => candidate.id)).toEqual(["local", "env-mini"]);
      }),
    );
  });

  it.effect("an explicit machine probes just that machine, by label", () => {
    const h = harness({
      placement: {
        agentPlacement: {
          mode: "local",
          machines: {
            "env-mini": {
              ...linkedMini.agentPlacement.machines["env-mini"],
              label: "Nick’s Mac Mini",
            },
          },
        },
      },
    });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeToken();
        const inputs = yield* machines.placementInputs(project, { requested: "nick's mac mini" });
        expect(inputs.candidates.map((candidate) => candidate.id)).toEqual(["local", "env-mini"]);
      }),
    );
  });

  it.effect(
    "a token the peer refuses reads as needing a new link and is not retried at once",
    () => {
      const h = harness({
        placement: {
          agentPlacement: { mode: "balanced", machines: linkedMini.agentPlacement.machines },
        },
      });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          // No stored token: the machine needs a new link.
          const inputs = yield* machines.placementInputs(project, { requested: undefined });
          expect(inputs.candidates.find((c) => c.id === "env-mini")?.ineligibleReason).toContain(
            "linked again",
          );
          expect(yield* machines.isReachable("env-mini")).toBe(false);
        }),
      );
    },
  );
});

const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    expiresAt: Schema.String,
    issuedAt: Schema.optionalKey(Schema.String),
    renewedAt: Schema.optionalKey(Schema.String),
    tagged: Schema.optionalKey(Schema.Boolean),
  }),
);
const RENEW_PATH = "/api/agent-machine/renew";
const RETIRE_PATH = "/api/agent-machine/retire";

/** Stores a token as a link from this build would, issued at `issuedAtMs` for `days`. */
const storeIssuedToken = (issuedAtMs: number, days = 30, token = "peer-token", tagged = true) =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(
      agentMachineSecretName("env-mini"),
      new TextEncoder().encode(
        encodeJson({
          token,
          issuedAt: iso(issuedAtMs),
          expiresAt: iso(issuedAtMs + days * DAY_MS),
          ...(tagged ? { tagged: true } : {}),
        }),
      ),
    );
  });

const readStored = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = Option.getOrThrow(yield* secrets.get(agentMachineSecretName("env-mini")));
  return yield* Schema.decodeUnknownEffect(StoredToken)(new TextDecoder().decode(bytes));
});

const checkMini = Effect.gen(function* () {
  const machines = yield* AgentMachines;
  const { machines: statuses } = yield* machines.manage({ action: "check" });
  return statuses.find((status) => status.id === "env-mini")!;
});

describe("AgentMachines link renewal", () => {
  it.effect("does nothing before the token is due and sleeps until it is", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(20 * DAY_MS - 30 * 60 * 1000);
        expect(yield* machines.renewDueTokens).toBe(30 * 60 * 1000);
        expect(h.peer.requests.some((request) => request.path === RENEW_PATH)).toBe(false);
      }),
    );
  });

  it.effect(
    "renews a due token over the link, proves the new one, then retires the old after a grace",
    () => {
      const h = harness({ placement: linkedMini });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          yield* storeIssuedToken(0);
          yield* TestClock.setTime(21 * DAY_MS);
          yield* machines.renewDueTokens;
          const paths = h.peer.requests.map((request) => request.path);
          // Identity before the token goes out, then renew with the old token, then prove the new one.
          expect(paths.indexOf("/.well-known/t3/environment")).toBeLessThan(
            paths.indexOf(RENEW_PATH),
          );
          const renew = h.peer.requests.find((request) => request.path === RENEW_PATH)!;
          expect(renew.authorization).toBe("Bearer peer-token");
          const proof = h.peer.requests.findLast(
            (request) => request.path === "/api/orchestration/shell",
          )!;
          expect(proof.authorization).toBe("Bearer renewed-token-1");
          const stored = yield* readStored;
          expect(stored.token).toBe("renewed-token-1");
          expect(stored.renewedAt).toBe(iso(21 * DAY_MS));
          expect(stored.expiresAt).toBe(iso(51 * DAY_MS));
          // The old token stays valid for calls in flight, then is given back.
          expect(h.peer.requests.some((request) => request.path === RETIRE_PATH)).toBe(false);
          yield* TestClock.adjust("2 minutes");
          yield* Effect.yieldNow;
          const retire = h.peer.requests.find((request) => request.path === RETIRE_PATH);
          expect(retire?.authorization).toBe("Bearer peer-token");
          const status = yield* checkMini;
          expect(status.tokenRenewedAt).toBe(iso(21 * DAY_MS));
          expect(status.tokenRenewal).toBeUndefined();
        }),
      );
    },
  );

  it.effect(
    "renews an untagged token at once (0.0.91 or a general machine link), then when due",
    () => {
      const h = harness({ placement: linkedMini });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          // 0.0.91 stored no issue time and no tag.
          yield* storeToken("env-mini", iso(30 * DAY_MS));
          yield* TestClock.setTime(1 * DAY_MS);
          yield* machines.renewDueTokens;
          expect(h.peer.state.renewed).toBe(1);
          const stored = yield* readStored;
          expect(stored.token).toBe("renewed-token-1");
          expect(stored.tagged).toBe(true);
          // Tagged now: nothing more until 10 days are left.
          yield* TestClock.setTime(2 * DAY_MS);
          yield* machines.renewDueTokens;
          expect(h.peer.state.renewed).toBe(1);
        }),
      );
    },
  );

  it.effect(
    "a token the issuer already tagged answers too early: remembered, renewed when due",
    () => {
      const peer = makePeer({ renewRefusal: "too-early" });
      const h = harness({ placement: linkedMini, peer });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          yield* storeIssuedToken(0, 30, "peer-token", false);
          yield* TestClock.setTime(1 * DAY_MS);
          const wait = yield* machines.renewDueTokens;
          expect((yield* readStored).tagged).toBe(true);
          expect(wait).toBe(60 * 60 * 1000);
          const status = yield* checkMini;
          expect(status.tokenRenewal).toBeUndefined();
          const renewCalls = () => peer.requests.filter((r) => r.path === RENEW_PATH).length;
          expect(renewCalls()).toBe(1);
          yield* TestClock.setTime(5 * DAY_MS);
          yield* machines.renewDueTokens;
          expect(renewCalls()).toBe(1);
        }),
      );
    },
  );

  it.effect("retries a renewal whose answer was lost and gets the same token", () => {
    const peer = makePeer({ dropRenewAnswers: 1 });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        const renewing = yield* Effect.forkChild(machines.renewDueTokens);
        // Let the retry's spacing elapse on the test clock.
        for (let step = 0; step < 20; step += 1) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(renewing);
        const renewCalls = peer.requests.filter((r) => r.path === RENEW_PATH);
        expect(renewCalls.map((r) => r.authorization)).toEqual([
          "Bearer peer-token",
          "Bearer peer-token",
        ]);
        // The retry repeats the same random request id, which is what lets the issuer answer again.
        const ids = renewCalls.map((r) => /"requestId":"([0-9a-f]{32})"/.exec(r.body ?? "")?.[1]);
        expect(ids[0]).toBeDefined();
        expect(ids[1]).toBe(ids[0]);
        expect(peer.state.renewed).toBe(1);
        expect((yield* readStored).token).toBe("renewed-token-1");
        expect((yield* checkMini).tokenRenewal).toBeUndefined();
      }),
    );
  });

  it.effect("stops when the token was already renewed by another copy of it", () => {
    const peer = makePeer({ renewRefusal: "already-renewed" });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        yield* machines.renewDueTokens;
        expect((yield* machines.healthOf("env-mini")).status).toBe("needs-relink");
        const status = yield* checkMini;
        expect(status.tokenRenewal).toBe("stopped");
        expect(status.tokenRenewalDetail).toContain("another copy");
        yield* TestClock.adjust("1 day");
        yield* machines.renewDueTokens;
        expect(peer.requests.filter((r) => r.path === RENEW_PATH)).toHaveLength(1);
      }),
    );
  });

  it.effect(
    "a link from a general pairing link is not renewable: it says so and does not retry",
    () => {
      const peer = makePeer({ renewRefusal: "not-renewable" });
      const h = harness({ placement: linkedMini, peer });
      return h.run(
        Effect.gen(function* () {
          const machines = yield* AgentMachines;
          yield* storeIssuedToken(0, 30, "peer-token", false);
          yield* TestClock.setTime(1 * DAY_MS);
          yield* machines.renewDueTokens;
          const status = yield* checkMini;
          expect(status.status).toBe("connected");
          expect(status.tokenRenewal).toBe("not-renewable");
          yield* TestClock.adjust("25 days");
          yield* machines.renewDueTokens;
          expect(peer.requests.filter((r) => r.path === RENEW_PATH)).toHaveLength(1);
        }),
      );
    },
  );

  it.effect("unlink during a renewal waits for it, then gives back the new token", () => {
    const peer = makePeer();
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        peer.state.renewGate = yield* Deferred.make<void>();
        peer.state.renewSeen = yield* Deferred.make<void>();
        const renewing = yield* Effect.forkChild(machines.renewDueTokens);
        yield* Deferred.await(peer.state.renewSeen);
        const unlinking = yield* Effect.forkChild(
          machines.manage({ action: "unlink", id: "env-mini" }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(peer.state.renewGate, undefined);
        yield* Fiber.join(renewing);
        yield* Fiber.join(unlinking);
        // Unlink won the token: nothing is restored, and the renewed token went back to the peer.
        expect(Option.isNone(yield* secrets.get(agentMachineSecretName("env-mini")))).toBe(true);
        const retired = peer.requests
          .filter((request) => request.path === RETIRE_PATH)
          .map((request) => request.authorization);
        expect(retired).toContain("Bearer renewed-token-1");
      }),
    );
  });

  it.effect("backs off while the machine is offline and renews when it is back", () => {
    const peer = makePeer({ reachable: false });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        expect(yield* machines.renewDueTokens).toBe(60 * 1000);
        const attempts = () => peer.requests.length;
        const afterFirst = attempts();
        // Inside the backoff: no new attempt.
        yield* TestClock.adjust("30 seconds");
        yield* machines.renewDueTokens;
        expect(attempts()).toBe(afterFirst);
        // Second failure doubles the wait.
        yield* TestClock.adjust("30 seconds");
        expect(yield* machines.renewDueTokens).toBe(2 * 60 * 1000);
        expect((yield* checkMini).tokenRenewal).toBe("retrying");
        peer.state.reachable = true;
        yield* TestClock.adjust("2 minutes");
        yield* machines.renewDueTokens;
        expect((yield* readStored).token).toBe("renewed-token-1");
        expect((yield* checkMini).tokenRenewal).toBeUndefined();
      }),
    );
  });

  it.effect("stops for good when the issuer refuses the token (revoked or unlinked there)", () => {
    const peer = makePeer({ renewStatus: 401 });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        yield* machines.renewDueTokens;
        const renewCalls = () => peer.requests.filter((r) => r.path === RENEW_PATH).length;
        expect(renewCalls()).toBe(1);
        expect((yield* machines.healthOf("env-mini")).status).toBe("needs-relink");
        yield* TestClock.adjust("2 days");
        yield* machines.renewDueTokens;
        expect(renewCalls()).toBe(1);
        expect((yield* readStored).token).toBe("peer-token");
      }),
    );
  });

  it.effect("keeps the token and says so when the other machine is too old to renew", () => {
    const peer = makePeer({ renewStatus: 404 });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        yield* machines.renewDueTokens;
        const status = yield* checkMini;
        expect(status.status).toBe("connected");
        expect(status.tokenRenewal).toBe("peer-outdated");
        expect(status.tokenRenewalDetail).toContain("Update it");
        expect((yield* readStored).token).toBe("peer-token");
      }),
    );
  });

  it.effect("never sends the token to a server that is not the linked machine", () => {
    const peer = makePeer({ descriptor: descriptorBody("env-impostor") });
    const h = harness({ placement: linkedMini, peer });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(21 * DAY_MS);
        yield* machines.renewDueTokens;
        expect(peer.requests.some((r) => r.authorization !== undefined)).toBe(false);
        expect((yield* checkMini).tokenRenewal).toBe("stopped");
      }),
    );
  });

  it.effect("an expired token is not renewed: the machine needs relinking", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* TestClock.setTime(31 * DAY_MS);
        yield* machines.renewDueTokens;
        expect(h.peer.state.renewed).toBe(0);
        expect((yield* machines.healthOf("env-mini")).status).toBe("needs-relink");
      }),
    );
  });

  it.effect("unlinking gives the token back to the other machine", () => {
    const h = harness({ placement: linkedMini });
    return h.run(
      Effect.gen(function* () {
        const machines = yield* AgentMachines;
        yield* storeIssuedToken(0);
        yield* machines.manage({ action: "unlink", id: "env-mini" });
        const retire = h.peer.requests.find((request) => request.path === RETIRE_PATH);
        expect(retire?.authorization).toBe("Bearer peer-token");
      }),
    );
  });
});
