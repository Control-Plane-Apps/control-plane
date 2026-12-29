import { MANAGER_PROOF_PATH, type ManagerProof } from "./remoteManager.ts";
import { AGENT_FIRST_MESSAGE_PREFIX } from "../orchestration/agentProtocol.ts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { CLAUDE_PLAN_PEER_PATH, type ClaudePlanAssignment } from "../claudePlans/peer.ts";
/**
 * The home server's HTTP client for a linked machine. It uses only the
 * environment routes every server already serves, with a bearer token limited
 * to `orchestration:read orchestration:operate`. Fork-owned; see
 * docs/internals/multi-machine-agents.md.
 *
 * @module AgentMachineClient
 */
import {
  type AgentWorkloadEstimate,
  type RemoteManagerIdentity,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  LOOKS_UP_START_HEADER,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type HostResourcesSnapshot,
  isGuardedHandoffCommand,
  type ClientOrchestrationCommand,
  type ExecutionEnvironmentDescriptor,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadDetailSnapshot,
} from "@cp/contracts";
import { isLocalLoopbackHost, isPrivateNetworkHost } from "@cp/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import * as HttpApiClient from "effect/unstable/httpapi/HttpApiClient";

import {
  LINK_RENEW_ROUTE_PATH,
  LINK_RETIRE_ROUTE_PATH,
  LINK_SCOPE_DENIED_HEADER,
} from "./linkToken.ts";

/** Orchestration protocol this build speaks; a peer that differs is refused. */
export const AGENT_MACHINE_PROTOCOL_VERSION = 1;
export const PEER_REQUEST_TIMEOUT = Duration.seconds(3);
/**
 * The same for the identity check of a poll and the first bytes of its answer. A new
 * connection needs two round trips, more with TLS, and each miss makes the next poll open one.
 */
export const POLL_REQUEST_TIMEOUT = Duration.seconds(6);
// A destination may spend five seconds on each controller read, including
// process startup and parsing. A turn reserves and then rechecks before commit.
const READINESS_TIMEOUT = Duration.seconds(8);
export const TURN_DISPATCH_TIMEOUT = Duration.seconds(13);
export const AGENT_MACHINE_SCOPE = `${AuthOrchestrationReadScope} ${AuthOrchestrationOperateScope}`;

export class PeerError extends Schema.TaggedError<PeerError>()("PeerError", {
  kind: Schema.Literals([
    "invalid-url",
    "unreachable",
    /** Sent, but no answer in time: the peer may still finish it. */
    "timeout",
    "unauthorized",
    "incompatible",
    "wrong-environment",
    "plan-forbidden",
    "rejected",
    "turn-refused",
    "deferred",
  ]),
  detail: Schema.String,
  /** A machine-readable reason the peer gave, such as a link renewal refusal. */
  code: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The origin to talk to: https, or http to a loopback, private-range or
 * tailnet host. The path, query and fragment (a pairing token) are dropped.
 */
export function validatePeerBaseUrl(raw: string): Effect.Effect<string, PeerError> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return Effect.fail(
      new PeerError({ kind: "invalid-url", detail: "That is not a valid address." }),
    );
  }
  const secure = url.protocol === "https:";
  const privateHttp =
    url.protocol === "http:" &&
    (isLocalLoopbackHost(url.hostname) || isPrivateNetworkHost(url.hostname));
  if (!secure && !privateHttp) {
    return Effect.fail(
      new PeerError({
        kind: "invalid-url",
        detail:
          "Use https, or http to a machine on your tailnet or private network. Plain http over the internet is refused.",
      }),
    );
  }
  return Effect.succeed(url.origin);
}

/** Allowed over the peer client: anything else could delete or rewrite the peer's work. */
export const PEER_COMMAND_ALLOWLIST = [
  "thread.create",
  "thread.turn.start",
  "thread.turn.interrupt",
  "thread.session.stop",
  "thread.archive",
  "thread.unarchive",
  "thread.settle",
] as const satisfies ReadonlyArray<ClientOrchestrationCommand["type"]>;

export type PeerCommand = Extract<
  ClientOrchestrationCommand,
  { type: (typeof PEER_COMMAND_ALLOWLIST)[number] }
>;

export const isPeerCommand = (command: ClientOrchestrationCommand): command is PeerCommand =>
  (command.type !== "thread.unarchive" || !!command.handoffRelease) &&
  (PEER_COMMAND_ALLOWLIST as ReadonlyArray<string>).includes(command.type);

const noRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const isPeerError = Schema.is(PeerError);

/** `PeerError.code` when the request never left this machine, so it may be repeated. */
export const NOT_SENT = "not-sent";
/** `PeerError.code` when the time of the whole send was over, so this request was not made. */
export const OUT_OF_TIME = "out-of-time";
/** The same for a request that got less than its usual time: no proof that its machine is gone. */
export const CUT_SHORT = "cut-short";
/** `PeerError.code` when the longer time of a poll ran out without a byte. */
export const POLL_UNANSWERED = "poll-unanswered";
/** Whether the machine cannot have received the request that failed with this. */
export const provesUnsent = (error: PeerError) =>
  error.code === NOT_SENT || error.code === OUT_OF_TIME;
/** `PeerError.code` when the reach route itself turned the request away, such as an op it does not know. */
export const REACH_REFUSED = "reach-refused";
const CONNECT_FAILURES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Whether no connection was made. A reset can follow a delivered request, so it does not count. */
const neverConnected = (error: unknown): boolean => {
  for (let cause = error, depth = 0; cause && depth < 6; depth++) {
    const { code, cause: next, reason } = cause as Record<"code" | "cause" | "reason", unknown>;
    if (typeof code === "string" && CONNECT_FAILURES.has(code)) return true;
    cause = next ?? reason;
  }
  return false;
};

/** Maps any transport or HTTP failure to a `PeerError`. Peer dispatch errors are opaque 500s. */
export function classifyPeerFailure(error: unknown): PeerError {
  if (isPeerError(error)) return error;
  const tag = (error as { readonly _tag?: string } | null)?._tag ?? "";
  const status = (error as { readonly response?: { readonly status?: number } } | null)?.response
    ?.status;
  if (
    tag === "EnvironmentAuthInvalidError" ||
    tag === "EnvironmentHttpUnauthorizedError" ||
    status === 401
  ) {
    return new PeerError({
      kind: "unauthorized",
      detail: "The linked machine rejected the token.",
    });
  }
  if (
    tag === "EnvironmentScopeRequiredError" ||
    tag === "EnvironmentOperationForbiddenError" ||
    tag === "EnvironmentHttpForbiddenError" ||
    status === 403
  ) {
    return new PeerError({
      kind: "unauthorized",
      detail: "The linked machine refused the token's access.",
    });
  }
  if (status === 404)
    return new PeerError({
      kind: "rejected",
      code: "missing-route",
      detail: "The linked server does not support this operation.",
    });
  if (tag === "TimeoutError") {
    return new PeerError({
      kind: "timeout",
      detail: "The linked machine did not answer in time.",
    });
  }
  if (tag.startsWith("Environment")) {
    return new PeerError({ kind: "rejected", detail: "The linked machine rejected the request." });
  }
  return new PeerError({
    kind: "unreachable",
    detail: "Could not reach the linked machine.",
    ...(neverConnected(error) ? { code: NOT_SENT } : {}),
  });
}

/**
 * How long a request may take, asked anew for each one: its own limit if it has one, else the
 * usual one. Inside a send, what comes first can get more and nothing outlasts the send.
 */
export const PeerRequestLimit = Context.Reference<
  (own?: Duration.Duration) => Effect.Effect<Duration.Duration>
>("cp/agentMachines/PeerRequestLimit", {
  defaultValue: () => (own) => Effect.succeed(own ?? PEER_REQUEST_TIMEOUT),
});
/** Less than this is not worth a request. */
const SHORTEST_REQUEST = Duration.seconds(1);
const requestLimit = (own?: Duration.Duration) =>
  Effect.gen(function* () {
    const limit = yield* (yield* PeerRequestLimit)(own);
    if (Duration.isLessThan(limit, SHORTEST_REQUEST))
      return yield* new PeerError({
        kind: "timeout",
        code: OUT_OF_TIME,
        detail: "The earlier requests took too long, so this one was not made.",
      });
    return limit;
  });
const isCut = (limit: Duration.Duration) => Duration.isLessThan(limit, PEER_REQUEST_TIMEOUT);

const call = <A, E, R>(effect: Effect.Effect<A, E, R>, own?: Duration.Duration) =>
  Effect.flatMap(requestLimit(own), (limit) =>
    effect.pipe(
      Effect.timeout(limit),
      Effect.mapError((error) => {
        const failure = classifyPeerFailure(error);
        if (failure.kind !== "timeout" || failure.code) return failure;
        const code = isCut(limit)
          ? CUT_SHORT
          : own === POLL_REQUEST_TIMEOUT
            ? POLL_UNANSWERED
            : undefined;
        return code ? new PeerError({ kind: "timeout", detail: failure.detail, code }) : failure;
      }),
    ),
  ).pipe(noRedirects);

const makeClient = (baseUrl: string) => HttpApiClient.make(EnvironmentHttpApi, { baseUrl });

/** The peer's own descriptor. Its environment id is checked before any token is sent. */
export const fetchPeerDescriptor = (
  baseUrl: string,
  limit?: Duration.Duration,
): Effect.Effect<ExecutionEnvironmentDescriptor, PeerError, HttpClient.HttpClient> =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      const descriptor = yield* client.metadata.descriptor();
      const version = descriptor.orchestrationProtocolVersion ?? 1;
      if (version !== AGENT_MACHINE_PROTOCOL_VERSION) {
        return yield* new PeerError({
          kind: "incompatible",
          detail: `The linked machine speaks protocol ${version}; this machine speaks ${AGENT_MACHINE_PROTOCOL_VERSION}. Update the older one.`,
        });
      }
      return descriptor;
    }),
    limit,
  );

/** Confirms the server at `baseUrl` is still the machine that was linked. */
export const requirePeerIdentity = (
  baseUrl: string,
  environmentId: string,
  limit?: Duration.Duration,
) =>
  fetchPeerDescriptor(baseUrl, limit).pipe(
    Effect.flatMap((descriptor) =>
      descriptor.environmentId === environmentId
        ? Effect.succeed(descriptor)
        : Effect.fail(
            new PeerError({
              kind: "wrong-environment",
              detail: "A different server answers at this address. Link the machine again.",
            }),
          ),
    ),
  );

/** Trades a pairing credential for a bearer session limited to read and operate. */
export const exchangePairingCredential = (input: {
  readonly baseUrl: string;
  readonly credential: string;
  readonly clientLabel: string;
}) =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(input.baseUrl);
      const result = yield* client.auth.token({
        payload: {
          grant_type: AuthTokenExchangeGrantType,
          subject_token: input.credential,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          scope: AGENT_MACHINE_SCOPE,
          client_label: input.clientLabel,
        },
        headers: {},
      } as Parameters<typeof client.auth.token>[0]);
      if (result.token_type !== "Bearer") {
        return yield* new PeerError({
          kind: "rejected",
          detail: "The linked machine issued a token this machine cannot use.",
        });
      }
      return {
        token: result.access_token,
        expiresInSeconds: result.expires_in,
      };
    }),
  );

export const fetchHandoffWorkspace = (
  baseUrl: string,
  token: string,
  projectId: string,
  threadId?: string,
  waitId?: string,
) =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      return yield* client.orchestration.handoffWorkspace({
        headers: bearer(token),
        params: { projectId: ProjectId.make(projectId) },
        payload: threadId
          ? { threadId: ThreadId.make(threadId), ...(waitId ? { waitId } : {}) }
          : {},
      });
    }),
    Duration.minutes(2),
  );

export const fetchHandoffThread = (
  baseUrl: string,
  token: string,
  projectId: string,
  threadId: string,
  waitId: string,
) =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      return yield* client.orchestration.handoffThread({
        headers: bearer(token),
        params: { projectId: ProjectId.make(projectId), threadId: ThreadId.make(threadId) },
        payload: { waitId },
      });
    }),
  );

export const fetchPeerWorkspace = (
  baseUrl: string,
  token: string,
  projectId: string,
  threadId: string,
) =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      return yield* client.orchestration.agentWorkspace({
        headers: bearer(token),
        params: { projectId: ProjectId.make(projectId), threadId: ThreadId.make(threadId) },
      });
    }),
  );

export const fetchPeerReadiness = (
  baseUrl: string,
  token: string,
  projectId: string,
  instanceId: string,
  model?: string,
  estimate?: AgentWorkloadEstimate,
  purpose?: "model",
  linkedRequestId?: string,
) =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      const result = yield* client.orchestration.projectReadiness({
        headers: bearer(token),
        params: { projectId: ProjectId.make(projectId) },
        payload: {
          instanceId,
          ...(model ? { model } : {}),
          ...(estimate ? { estimate } : {}),
          ...(purpose ? { purpose } : {}),
          ...(linkedRequestId ? { linkedRequestId } : {}),
        },
      });
      // The estimate is forwarded for peers on 0.0.135 and earlier. Whether a peer
      // echoes it no longer matters: only live consumption decides placement.
      return result;
    }),
    READINESS_TIMEOUT,
  );

type MatchedProjects = readonly { readonly projectId: string; readonly peerProjectId: string }[];
export function freshPeerResources(
  sample: HostResourcesSnapshot,
  now: number,
  projects: MatchedProjects = [],
) {
  const age = now - sample.sampledAt;
  if (age < 0 || age > 60_000 || sample.availableMemoryBytes > sample.totalMemoryBytes) {
    return undefined;
  }
  const waits = sample.capacityWaits?.flatMap((wait) => {
    const matches = projects.filter((p) => p.peerProjectId === wait.projectId);
    const home = matches[0];
    return home &&
      matches.length === 1 &&
      projects.filter((p) => p.projectId === home.projectId).length === 1
      ? [{ ...wait, projectId: home.projectId }]
      : [];
  });
  return {
    ...(waits?.length ? { capacityWaits: waits } : {}),
    availableBytes: sample.availableMemoryBytes,
    totalMemoryBytes: sample.totalMemoryBytes,
    resourcesSampledAt: sample.sampledAt,
    ...(sample.cpuCount > 0 ? { cpuCount: sample.cpuCount } : {}),
    ...(sample.cpuUtilization !== null ? { cpuUtilization: sample.cpuUtilization } : {}),
    ...(sample.diskAvailableBytes != null ? { diskAvailableBytes: sample.diskAvailableBytes } : {}),
    ...(sample.diskIoBytesPerSecond != null
      ? { diskIoBytesPerSecond: sample.diskIoBytesPerSecond }
      : {}),
    ...(sample.memoryTight !== undefined ? { memoryTight: sample.memoryTight } : {}),
  };
}

const fetchPeerHostResourcesRaw = (
  baseUrl: string,
  token: string,
  input: { readonly waitProjects?: ReadonlyArray<string> },
  timeout: Duration.Duration,
): Effect.Effect<HostResourcesSnapshot, PeerError, HttpClient.HttpClient> =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      const { ticket } = yield* client.auth.webSocketTicket({ headers: bearer(token) });
      const url = new URL("/ws", baseUrl);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("wsTicket", ticket);
      const protocol = RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Socket.layerWebSocket(url.href).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
        ),
        Layer.provide(RpcSerialization.layerJson),
      );
      return yield* RpcClient.make(WsRpcGroup).pipe(
        Effect.flatMap((rpc) => rpc[WS_METHODS.serverGetHostResources](input)),
        Effect.provide(protocol),
        Effect.scoped,
      );
    }),
    timeout,
  );

/** Read a linked peer's whole-host resource snapshot for fleet monitoring. */
export const fetchPeerHostResourcesSnapshot = (
  baseUrl: string,
  token: string,
): Effect.Effect<HostResourcesSnapshot, PeerError, HttpClient.HttpClient> =>
  fetchPeerHostResourcesRaw(baseUrl, token, {}, PEER_REQUEST_TIMEOUT);

/** Keep the ticket exchange and scoped socket inside one optional check budget. */
export const fetchPeerHostResources = (
  baseUrl: string,
  token: string,
  projects: MatchedProjects = [],
) =>
  fetchPeerHostResourcesRaw(
    baseUrl,
    token,
    { waitProjects: projects.map((p) => p.peerProjectId) },
    Duration.seconds(1),
  ).pipe(
    Effect.flatMap((sample) =>
      Effect.map(Clock.currentTimeMillis, (now) => freshPeerResources(sample, now, projects)),
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );

/** `PeerError.code` of a timeout while the answer was still arriving: a slow peer, not a gone one. */
export const STILL_ANSWERING = "still-answering";
/** The same for a patient read, which had time for any useful answer. */
export const ANSWER_TOO_LONG = "answer-too-long";
/** Silence longer than this at the time limit counts as no answer. */
const STILL_ANSWERING_MS = 2_000;
/** The longest a patient shell read may take, however steadily its bytes arrive. */
export const PATIENT_SHELL_TIMEOUT = Duration.seconds(15);

/**
 * The peer's shell. It grows with the number of threads, so a slow link can need
 * several seconds for it. A caller gets `PeerRequestLimit` for the whole
 * answer. A `patient` one gets `POLL_REQUEST_TIMEOUT` for the first bytes and the
 * usual limit between any two, up to `PATIENT_SHELL_TIMEOUT` in total, so silence still ends it early.
 */
export const fetchPeerShell = (
  baseUrl: string,
  token: string,
  patient = false,
): Effect.Effect<OrchestrationShellSnapshot, PeerError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const limitMs = Duration.toMillis(
      yield* requestLimit(patient ? POLL_REQUEST_TIMEOUT : undefined),
    );
    const pauseMs = Math.min(limitMs, Duration.toMillis(PEER_REQUEST_TIMEOUT));
    const startedAt = yield* Clock.currentTimeMillis;
    let bytesAt: number | undefined;
    // Only a JSON answer is the peer's. A proxy page gets the plain limit.
    const watchBody = (response: HttpClientResponse.HttpClientResponse) =>
      response.status !== 200 || !response.headers["content-type"]?.startsWith("application/json")
        ? Effect.succeed(response)
        : Effect.gen(function* () {
            const chunks: Array<Uint8Array> = [];
            yield* Stream.runForEach(response.stream, (chunk) =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                bytesAt = now;
                chunks.push(chunk);
              }),
            );
            return HttpClientResponse.fromWeb(
              response.request,
              new Response(Buffer.concat(chunks), { headers: response.headers }),
            );
          });
    const client = yield* HttpApiClient.make(EnvironmentHttpApi, {
      baseUrl,
      transformClient: HttpClient.transformResponse(Effect.flatMap(watchBody)),
    });
    const giveUp = Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const deadline = patient
          ? Math.min(
              bytesAt === undefined ? startedAt + limitMs : bytesAt + pauseMs,
              startedAt + Duration.toMillis(PATIENT_SHELL_TIMEOUT),
            )
          : startedAt + limitMs;
        if (now >= deadline)
          return yield* new PeerError({
            kind: "timeout",
            detail: "The linked machine did not answer in time.",
            ...(bytesAt !== undefined && now - bytesAt < STILL_ANSWERING_MS
              ? { code: patient ? ANSWER_TOO_LONG : STILL_ANSWERING }
              : limitMs < Duration.toMillis(PEER_REQUEST_TIMEOUT)
                ? { code: CUT_SHORT }
                : patient && bytesAt === undefined
                  ? { code: POLL_UNANSWERED }
                  : {}),
          });
        yield* Effect.sleep(deadline - now);
      }
    });
    return yield* Effect.raceFirst(
      client.orchestration.shellSnapshot({ headers: bearer(token) }),
      giveUp,
    );
  }).pipe(noRedirects, Effect.mapError(classifyPeerFailure));

/** None when the peer has no such thread. */
export const fetchPeerThread = (
  baseUrl: string,
  token: string,
  threadId: string,
  turnLimit: number,
  beforeCursor?: string,
  decisionRequest?: string,
  includeArchived?: boolean,
): Effect.Effect<
  Option.Option<OrchestrationThreadDetailSnapshot>,
  PeerError,
  HttpClient.HttpClient
> =>
  call(
    Effect.gen(function* () {
      const client = yield* makeClient(baseUrl);
      return yield* client.orchestration
        .threadSnapshot({
          headers: bearer(token),
          params: { threadId },
          payload: {
            turnLimit,
            ...(decisionRequest ? { decisionRequest } : {}),
            ...(includeArchived ? { includeArchived: "true" } : {}),
            agentTurns: "true",
            ...(beforeCursor ? { beforeCursor } : {}),
          },
        } as Parameters<typeof client.orchestration.threadSnapshot>[0])
        .pipe(
          Effect.map(Option.some),
          Effect.catchIf(
            (error) =>
              (error as { readonly _tag?: string })._tag === "EnvironmentResourceNotFoundError",
            () => Effect.succeed(Option.none<OrchestrationThreadDetailSnapshot>()),
          ),
        );
    }),
  ) as Effect.Effect<
    Option.Option<OrchestrationThreadDetailSnapshot>,
    PeerError,
    HttpClient.HttpClient
  >;

/** A destination refused an automatic create for capacity before committing it. */
export const CREATE_REFUSED = "create-capacity-refused";

/**
 * A matched capacity deferral can retry the same command. A matched durable
 * refusal is terminal. Opaque delivery failures retain the original command ID.
 */
export const dispatchPeerCommand = (
  baseUrl: string,
  token: string,
  command: PeerCommand,
  estimate?: AgentWorkloadEstimate,
  manager?: RemoteManagerIdentity,
  /** Create this thread and start this first turn under the peer's one launch check. */
  bundledCreate?: PeerCommand,
) =>
  isPeerCommand(command)
    ? call(
        Effect.gen(function* () {
          const client = yield* makeClient(baseUrl);
          // Older servers strip unknown optional fields. A distinct route makes a
          // downgrade fail closed instead of creating a runnable destination.
          const firstTurn =
            command.type === "thread.turn.start" &&
            command.message.messageId.startsWith(AGENT_FIRST_MESSAGE_PREFIX);
          if (estimate && !firstTurn)
            return yield* new PeerError({
              kind: "rejected",
              detail: "Only an agent first turn accepts a workload estimate.",
            });
          if (manager) {
            if (command.type !== "thread.create")
              return yield* new PeerError({
                kind: "rejected",
                detail: "Expected manager creation.",
              });
            yield* client.orchestration.remoteManagerCreate({
              headers: bearer(token),
              payload: { command, manager },
            });
            return;
          }
          if (bundledCreate) {
            if (
              bundledCreate.type !== "thread.create" ||
              !firstTurn ||
              bundledCreate.threadId !== command.threadId
            )
              return yield* new PeerError({
                kind: "rejected",
                detail: "Only an agent's create and its first turn launch together.",
              });
            // Only a refusal naming the create proves nothing was created. An
            // older peer without the route gets the plain create, then the turn below.
            const launched = yield* client.orchestration
              .admittedAgentLaunch({
                headers: bearer(token),
                payload: {
                  create: bundledCreate,
                  turn: command,
                  ...(estimate ? { estimate } : {}),
                },
              })
              .pipe(
                Effect.as(true),
                Effect.catchTag("EnvironmentCapacityDeferredError", (error) =>
                  Effect.fail(
                    error.commandId === bundledCreate.commandId &&
                      error.threadId === bundledCreate.threadId
                      ? new PeerError({
                          kind: "deferred",
                          code: CREATE_REFUSED,
                          detail: error.detail,
                        })
                      : error.commandId === command.commandId && error.threadId === command.threadId
                        ? new PeerError({ kind: "deferred", detail: error.detail })
                        : new PeerError({
                            kind: "unreachable",
                            detail: "Mismatched capacity response.",
                          }),
                  ),
                ),
                Effect.catchTag("EnvironmentTurnRefusedError", (refusal) =>
                  Effect.fail(
                    refusal.commandId === command.commandId && refusal.threadId === command.threadId
                      ? new PeerError({ kind: "turn-refused", detail: refusal.detail })
                      : new PeerError({
                          kind: "unreachable",
                          detail: "Received a refusal for a different command.",
                        }),
                  ),
                ),
                Effect.catchIf(
                  (error) => classifyPeerFailure(error).code === "missing-route",
                  () => Effect.succeed(false),
                ),
              );
            if (launched) return;
            yield* client.orchestration.dispatch({
              headers: bearer(token),
              payload: bundledCreate,
            } as Parameters<typeof client.orchestration.dispatch>[0]);
          }
          const dispatch =
            "agentLifecycle" in command && command.agentLifecycle
              ? client.orchestration.agentLifecycle
              : firstTurn
                ? client.orchestration.agentStart
                : isGuardedHandoffCommand(command)
                  ? client.orchestration.handoffDispatch
                  : client.orchestration.dispatch;
          const request = {
            headers: {
              ...bearer(token),
              // This release asks for a start again before it says that it did not arrive.
              ...(dispatch === client.orchestration.dispatch && command.type === "thread.turn.start"
                ? { [LOOKS_UP_START_HEADER]: "1" }
                : {}),
            },
            payload: command,
          } as Parameters<typeof client.orchestration.dispatch>[0];
          const { sequence } = yield* (
            estimate && firstTurn
              ? client.orchestration.estimatedAgentStart({
                  headers: bearer(token),
                  payload: { command, estimate },
                })
              : dispatch(request)
          ).pipe(
            Effect.catchTag("EnvironmentCapacityDeferredError", (error) =>
              Effect.fail(
                command.type === "thread.turn.start" &&
                  error.commandId === command.commandId &&
                  error.threadId === command.threadId
                  ? new PeerError({ kind: "deferred", detail: error.detail })
                  : new PeerError({ kind: "unreachable", detail: "Mismatched capacity response." }),
              ),
            ),
            Effect.catchTag("EnvironmentTurnRefusedError", (refusal) =>
              Effect.fail(
                (command.type === "thread.turn.start" ||
                  ("agentLifecycle" in command && command.agentLifecycle)) &&
                  refusal.commandId === command.commandId &&
                  refusal.threadId === command.threadId
                  ? new PeerError({ kind: "turn-refused", detail: refusal.detail })
                  : new PeerError({
                      kind: "unreachable",
                      detail: "Received a refusal for a different command.",
                    }),
              ),
            ),
          );
          return { sequence };
        }),
        command.type === "thread.turn.start" ? TURN_DISPATCH_TIMEOUT : undefined,
      )
    : Effect.fail(
        new PeerError({
          kind: "rejected",
          detail: `Command ${(command as { type: string }).type} is not allowed on a linked machine.`,
        }),
      );

/** Path of the cross-server reach route every server serves. */
export const REACH_ROUTE_PATH = "/api/reach";
/** A reach op may read several snapshots on the peer, so it gets longer than a probe. */
export const REACH_REQUEST_TIMEOUT = Duration.seconds(8);

/**
 * Posts one reach op. Answers with the peer's JSON body; a 401 or 403 is
 * `unauthorized`, any other non-2xx `rejected`, a transport failure or
 * timeout `unreachable`. Only the statuses the reach route itself answers with
 * carry `REACH_REFUSED`: a tunnel or proxy in between answers with a page or
 * with a status of its own, which says nothing about the request.
 */
export const postPeerReach = (
  baseUrl: string,
  token: string,
  body: unknown,
  timeout: Duration.Duration = REACH_REQUEST_TIMEOUT,
): Effect.Effect<unknown, PeerError, HttpClient.HttpClient> =>
  call(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = HttpClientRequest.post(new URL(REACH_ROUTE_PATH, baseUrl).toString()).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        HttpClientRequest.bodyJsonUnsafe(body),
      );
      const response = yield* client.execute(request);
      const page = (response.headers["content-type"] ?? "").includes("text/html");
      if (!page && (response.status === 401 || response.status === 403)) {
        return yield* new PeerError({
          kind: "unauthorized",
          detail: "The linked machine rejected the token.",
        });
      }
      if (!page && response.status === 404) {
        return yield* new PeerError({
          kind: "incompatible",
          detail: "The linked machine does not serve cross-server reach yet. Update it.",
        });
      }
      if (response.status < 200 || response.status >= 300) {
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        const reason = text.trim().slice(0, 200);
        if (page || reason.startsWith("<") || (response.status !== 400 && response.status !== 413))
          return yield* new PeerError({
            kind: "rejected",
            detail: `The link answered with an error (${response.status}) that did not come from Control Plane there.`,
          });
        return yield* new PeerError({
          kind: "rejected",
          code: REACH_REFUSED,
          detail: `The linked machine refused the request (${response.status}${reason.length > 0 ? `: ${reason}` : ""}).`,
        });
      }
      return yield* response.json;
    }),
    timeout,
  );

const RenewedTokenBody = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.Number,
});
const decodeRenewedTokenBody = Schema.decodeUnknownOption(RenewedTokenBody);

const postLinkToken = (
  baseUrl: string,
  path: string,
  token: string,
  body: unknown,
): Effect.Effect<unknown, PeerError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.post(new URL(path, baseUrl).toString()).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
      HttpClientRequest.bodyJsonUnsafe(body),
    );
    const response = yield* client.execute(request);
    // Older peers return the same 403 for a plan owner mismatch and invalid scopes.
    // Leave ambiguous refusals to the authenticated shell check during placement.
    if (
      path === CLAUDE_PLAN_PEER_PATH &&
      response.status === 403 &&
      response.headers[LINK_SCOPE_DENIED_HEADER] !== "1"
    ) {
      return yield* new PeerError({
        kind: "plan-forbidden",
        detail: "The linked machine refused the Claude plan assignment.",
      });
    }
    if (response.status === 401 || response.status === 403) {
      return yield* new PeerError({
        kind: "unauthorized",
        detail: "The linked machine no longer accepts this link. Link it again.",
      });
    }
    if (response.status === 404) {
      // A build from before renewal: the token works until it expires.
      return yield* new PeerError({
        kind: "incompatible",
        detail: "The linked machine runs an older version that cannot renew links. Update it.",
      });
    }
    if (response.status === 409) {
      const refusal = yield* response.json.pipe(Effect.orElseSucceed(() => null));
      const code =
        typeof refusal === "object" && refusal !== null && "error" in refusal
          ? String((refusal as { readonly error: unknown }).error)
          : "unknown";
      return yield* new PeerError({
        kind: "rejected",
        code,
        detail: `The linked machine refused to renew the link (${code}).`,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new PeerError({
        kind: "rejected",
        detail: `The linked machine refused to renew the link (${response.status}).`,
      });
    }
    return yield* response.json;
  }).pipe(
    Effect.timeout(path === CLAUDE_PLAN_PEER_PATH ? "2 minutes" : LINK_TOKEN_REQUEST_TIMEOUT),
    noRedirects,
    Effect.mapError(classifyPeerFailure),
  );

/**
 * The issuer cuts the old token to a short grace as it answers, so a lost
 * answer costs the link: allow more than a probe.
 */
export const LINK_TOKEN_REQUEST_TIMEOUT = Duration.seconds(10);

/** Trades a still-valid link token for a fresh one; the old one keeps working until retired. */
export const renewPeerToken = (input: {
  readonly baseUrl: string;
  readonly token: string;
  /** This machine's id, so the peer can revoke the new token when it unlinks this machine. */
  readonly environmentId: string;
  /** Random per renewal and reused on retries, so a retry after a lost answer gets the same token. */
  readonly requestId: string;
}): Effect.Effect<
  { readonly token: string; readonly expiresInSeconds: number },
  PeerError,
  HttpClient.HttpClient
> =>
  postLinkToken(input.baseUrl, LINK_RENEW_ROUTE_PATH, input.token, {
    environmentId: input.environmentId,
    requestId: input.requestId,
  }).pipe(
    Effect.flatMap((body) => {
      const decoded = decodeRenewedTokenBody(body);
      if (
        Option.isNone(decoded) ||
        decoded.value.token_type !== "Bearer" ||
        decoded.value.access_token.length === 0
      ) {
        return Effect.fail(
          new PeerError({
            kind: "rejected",
            detail: "The linked machine issued a token this machine cannot use.",
          }),
        );
      }
      return Effect.succeed({
        token: decoded.value.access_token,
        expiresInSeconds: decoded.value.expires_in,
      });
    }),
  );

/** Revokes `token` on the peer. Used for the old token after renewal and when unlinking. */
export const retirePeerToken = (
  baseUrl: string,
  token: string,
): Effect.Effect<void, PeerError, HttpClient.HttpClient> =>
  postLinkToken(baseUrl, LINK_RETIRE_ROUTE_PATH, token, {}).pipe(Effect.asVoid);

export const sendClaudePlanAssignment = (
  baseUrl: string,
  token: string,
  assignment: ClaudePlanAssignment,
) =>
  postLinkToken(baseUrl, CLAUDE_PLAN_PEER_PATH, token, assignment).pipe(
    Effect.flatMap((body) => {
      const receipt = Schema.decodeUnknownOption(
        Schema.Struct({
          status: Schema.Literals(["switched", "needsSignIn"]),
          running: Schema.NullOr(Schema.Int),
          revision: Schema.Int,
        }),
      )(body);
      return Option.isSome(receipt) && receipt.value.revision === assignment.revision
        ? Effect.succeed(receipt.value)
        : Effect.fail(new PeerError({ kind: "rejected", detail: "Invalid Claude plan receipt." }));
    }),
  );

const isManagerProof = Schema.is(Schema.Struct({ verified: Schema.Literal(true) }));

export const requestManagerProof = (baseUrl: string, token: string, proof: ManagerProof) =>
  postLinkToken(baseUrl, MANAGER_PROOF_PATH, token, proof).pipe(
    Effect.timeout(PEER_REQUEST_TIMEOUT),
    Effect.map(isManagerProof),
  );
