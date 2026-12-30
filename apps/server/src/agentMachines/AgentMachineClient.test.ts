import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  CommandId,
  LOOKS_UP_START_HEADER,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ClientOrchestrationCommand,
} from "@cp/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/unstable/http";

import {
  AGENT_MACHINE_PROTOCOL_VERSION,
  AGENT_MACHINE_SCOPE,
  PEER_COMMAND_ALLOWLIST,
  PEER_REQUEST_TIMEOUT,
  TURN_DISPATCH_TIMEOUT,
  PeerError,
  classifyPeerFailure,
  NOT_SENT,
  postPeerReach,
  REACH_REFUSED,
  CREATE_REFUSED,
  dispatchPeerCommand,
  exchangePairingCredential,
  fetchPeerDescriptor,
  fetchPeerReadiness,
  fetchPeerHostResources,
  freshPeerResources,
  fetchPeerShell,
  fetchPeerThread,
  isPeerCommand,
  requirePeerIdentity,
  sendClaudePlanAssignment,
  validatePeerBaseUrl,
  type PeerCommand,
} from "./AgentMachineClient.ts";

const JsonString = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(JsonString);
const decodeJson = Schema.decodeUnknownSync(JsonString);

const BASE_URL = "http://mini.tailnet.ts.net:3773";

const failureOf = <A, R>(effect: Effect.Effect<A, PeerError, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => ({ kind: error.kind, detail: error.detail })));

describe("validatePeerBaseUrl", () => {
  it.effect("accepts https anywhere and http to loopback, private and tailnet hosts", () =>
    Effect.gen(function* () {
      for (const [raw, origin] of [
        ["https://example.com", "https://example.com"],
        ["https://example.com:8443", "https://example.com:8443"],
        ["http://localhost:3773", "http://localhost:3773"],
        ["http://127.0.0.1:3773", "http://127.0.0.1:3773"],
        ["http://10.0.0.5:3773", "http://10.0.0.5:3773"],
        ["http://192.168.1.20", "http://192.168.1.20"],
        ["http://100.64.0.1:3773", "http://100.64.0.1:3773"],
        ["http://100.101.102.103", "http://100.101.102.103"],
        ["http://mini.tailnet.ts.net:3773", "http://mini.tailnet.ts.net:3773"],
        ["  http://mini.tailnet.ts.net  ", "http://mini.tailnet.ts.net"],
      ] as const) {
        expect(yield* validatePeerBaseUrl(raw), raw).toBe(origin);
      }
    }),
  );

  it.effect("refuses plain http over the internet and anything that is not a URL", () =>
    Effect.gen(function* () {
      for (const raw of [
        "http://example.com",
        "http://8.8.8.8:3773",
        "http://100.128.0.1",
        "ftp://10.0.0.5",
        "not a url",
        "",
        "mini.tailnet.ts.net:3773",
      ]) {
        const error = yield* Effect.flip(validatePeerBaseUrl(raw));
        expect(error.kind, raw).toBe("invalid-url");
      }
    }),
  );

  it.effect("drops the path, query and fragment so a pairing token never survives", () =>
    Effect.gen(function* () {
      const origin = yield* validatePeerBaseUrl(
        "https://mini.tailnet.ts.net/pair?token=SECRET#token=SECRET",
      );
      expect(origin).toBe("https://mini.tailnet.ts.net");
      expect(yield* validatePeerBaseUrl("http://10.0.0.5:3773/some/path/#credential=SECRET")).toBe(
        "http://10.0.0.5:3773",
      );
    }),
  );
});

const command = (type: string) =>
  ({
    type,
    commandId: `cmd-${type}`,
    threadId: "thread-1",
  }) as unknown as ClientOrchestrationCommand;

describe("peer command allowlist", () => {
  it("allows agent commands and restricts unarchive to handoff releases", () => {
    expect([...PEER_COMMAND_ALLOWLIST].toSorted()).toEqual(
      [
        "thread.archive",
        "thread.unarchive",
        "thread.create",
        "thread.session.stop",
        "thread.settle",
        "thread.turn.interrupt",
        "thread.turn.start",
      ].toSorted(),
    );
    for (const type of PEER_COMMAND_ALLOWLIST) {
      expect(isPeerCommand(command(type)), type).toBe(type !== "thread.unarchive");
    }
  });

  it("rejects destructive and project commands", () => {
    for (const type of [
      "thread.delete",
      "project.delete",
      "project.create",
      "thread.meta.update",
    ]) {
      expect(isPeerCommand(command(type)), type).toBe(false);
    }
  });
});

describe("classifyPeerFailure", () => {
  const kindOf = (error: unknown) => classifyPeerFailure(error).kind;

  it("maps 401 and auth failures to unauthorized", () => {
    expect(kindOf({ _tag: "EnvironmentAuthInvalidError" })).toBe("unauthorized");
    expect(kindOf({ _tag: "EnvironmentHttpUnauthorizedError" })).toBe("unauthorized");
    expect(kindOf({ _tag: "ResponseError", response: { status: 401 } })).toBe("unauthorized");
  });

  it("maps 403 and scope failures to unauthorized", () => {
    for (const tag of [
      "EnvironmentScopeRequiredError",
      "EnvironmentOperationForbiddenError",
      "EnvironmentHttpForbiddenError",
    ]) {
      expect(kindOf({ _tag: tag }), tag).toBe("unauthorized");
    }
    expect(kindOf({ _tag: "ResponseError", response: { status: 403 } })).toBe("unauthorized");
  });

  it("maps a timeout to its own kind: the peer may still finish", () => {
    expect(kindOf({ _tag: "TimeoutError" })).toBe("timeout");
  });

  it("maps other environment errors to rejected", () => {
    for (const tag of [
      "EnvironmentInternalError",
      "EnvironmentRequestInvalidError",
      "EnvironmentResourceNotFoundError",
    ]) {
      expect(kindOf({ _tag: tag }), tag).toBe("rejected");
    }
  });

  it("maps anything unknown to unreachable", () => {
    for (const error of [
      new Error("socket hang up"),
      { _tag: "TransportError" },
      { _tag: "ResponseError", response: { status: 500 } },
      null,
      undefined,
      "boom",
    ]) {
      expect(kindOf(error)).toBe("unreachable");
    }
  });

  it("proves a request was not sent only when no connection was made", () => {
    const failed = (code: string) =>
      classifyPeerFailure({
        _tag: "HttpClientError",
        reason: {
          _tag: "TransportError",
          cause: new TypeError("fetch failed", { cause: { code } }),
        },
      });
    expect(failed("ECONNREFUSED")).toMatchObject({ kind: "unreachable", code: NOT_SENT });
    // The other machine may already have acted before it dropped these.
    expect(failed("ECONNRESET").code).toBeUndefined();
    expect(failed("UND_ERR_SOCKET").code).toBeUndefined();
  });

  it("passes a PeerError through unchanged", () => {
    const error = new PeerError({ kind: "wrong-environment", detail: "Different server." });
    expect(classifyPeerFailure(error)).toBe(error);
  });
});

// ── HTTP ───────────────────────────────────────────────────────────

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

const bodyText = (request: HttpClientRequest.HttpClientRequest): string | null => {
  const body = request.body;
  switch (body._tag) {
    case "Uint8Array":
      return new TextDecoder().decode(body.body);
    case "Raw":
      return typeof body.body === "string" ? body.body : String(body.body);
    default:
      return null;
  }
};

describe("postPeerReach", () => {
  const answer = (status: number, body: string, type: string) =>
    postPeerReach(BASE_URL, "token", {}).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, { status, headers: { "content-type": type } }),
            ),
          ),
        ),
      ),
      Effect.asVoid,
      Effect.flip,
      Effect.map(({ kind, code }) => ({ kind, code })),
    );

  it.effect("takes only Control Plane's own answer as a refusal", () =>
    Effect.gen(function* () {
      for (const [status, body] of [
        [400, "Bad Request"],
        [413, "Request too large"],
      ] as const)
        expect(yield* answer(status, body, "text/plain")).toEqual({
          kind: "rejected",
          code: REACH_REFUSED,
        });
      expect(yield* answer(401, "Unauthorized", "text/plain")).toMatchObject({
        kind: "unauthorized",
      });
      const unknown = { kind: "rejected", code: undefined };
      for (const status of [408, 429, 500, 502, 503, 504, 530])
        expect(yield* answer(status, "error", "text/plain"), `${status}`).toEqual(unknown);
      for (const status of [400, 401, 403, 404, 413, 502])
        expect(
          yield* answer(status, "<!DOCTYPE html>", "text/html; charset=UTF-8"),
          `${status} page`,
        ).toEqual(unknown);
    }),
  );
});

/** A fake peer: each request is recorded and answered by `respond`. */
const fakePeer = (
  respond: (request: Recorded) => { readonly status: number; readonly body: unknown },
  delayMs = 0,
) => {
  const requests: Array<Recorded> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const recorded: Recorded = {
        method: request.method,
        url: url.toString(),
        headers: request.headers,
        body: bodyText(request),
      };
      requests.push(recorded);
      const { status, body } = respond(recorded);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(encodeJson(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        ),
      ).pipe(Effect.delay(delayMs));
    }),
  );
  return { requests, layer };
};

const descriptor = (overrides: Record<string, unknown> = {}) => ({
  environmentId: "env-mini",
  label: "Mac Mini",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.40",
  orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION,
  capabilities: {},
  ...overrides,
});

const authInvalid = {
  _tag: "EnvironmentAuthInvalidError",
  code: "auth_invalid",
  reason: "invalid_credential",
  traceId: "trace-1",
};

describe("Claude plan assignments", () => {
  it.effect("retries an offline or older peer with just the same revision and identity", () => {
    const assignment = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      role: "projects" as const,
      revision: 3,
      identity: "1".repeat(64),
    };
    let status = 503;
    const peer = fakePeer(() => ({
      status,
      body: { status: "switched", revision: 3, running: 1 },
    }));
    const send = sendClaudePlanAssignment(BASE_URL, "fake-link", assignment);
    return Effect.gen(function* () {
      expect((yield* Effect.flip(send)).kind).toBe("rejected");
      status = 404;
      expect((yield* Effect.flip(send)).kind).toBe("incompatible");
      status = 200;
      expect(yield* send).toEqual({ status: "switched", revision: 3, running: 1 });
      for (const request of peer.requests) {
        expect(request.url).toBe(BASE_URL + "/api/agent-machine/claude-plan");
        expect(request.headers.authorization).toBe("Bearer fake-link");
        expect(decodeJson(request.body!)).toEqual(assignment);
      }
      expect(PEER_COMMAND_ALLOWLIST).not.toContain("server.setClaudePlan");
    }).pipe(Effect.provide(peer.layer));
  });
});

describe("fetchPeerDescriptor and requirePeerIdentity", () => {
  it.effect("reads the descriptor from the well-known route", () => {
    const peer = fakePeer(() => ({ status: 200, body: descriptor() }));
    return Effect.gen(function* () {
      const result = yield* fetchPeerDescriptor(BASE_URL);
      expect(result.environmentId).toBe("env-mini");
      expect(result.label).toBe("Mac Mini");
      expect(peer.requests.map((r) => [r.method, r.url])).toEqual([
        ["GET", `${BASE_URL}/.well-known/t3/environment`],
      ]);
      expect(peer.requests[0]!.headers["authorization"]).toBeUndefined();
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("reads a descriptor without a protocol version as protocol 1", () => {
    const { orchestrationProtocolVersion: _omit, ...legacy } = descriptor();
    const peer = fakePeer(() => ({ status: 200, body: legacy }));
    return fetchPeerDescriptor(BASE_URL).pipe(
      Effect.map((result) => expect(result.environmentId).toBe("env-mini")),
      Effect.provide(peer.layer),
    );
  });

  it.effect("refuses a peer that speaks another orchestration protocol", () => {
    const peer = fakePeer(() => ({
      status: 200,
      body: descriptor({ orchestrationProtocolVersion: AGENT_MACHINE_PROTOCOL_VERSION + 1 }),
    }));
    return Effect.gen(function* () {
      const failure = yield* failureOf(fetchPeerDescriptor(BASE_URL));
      expect(failure.kind).toBe("incompatible");
      expect(failure.detail).toContain(`protocol ${AGENT_MACHINE_PROTOCOL_VERSION + 1}`);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect(
    "requirePeerIdentity passes for the linked environment id and fails for another",
    () => {
      const peer = fakePeer(() => ({ status: 200, body: descriptor() }));
      return Effect.gen(function* () {
        const ok = yield* requirePeerIdentity(BASE_URL, "env-mini");
        expect(ok.environmentId).toBe("env-mini");
        const failure = yield* failureOf(requirePeerIdentity(BASE_URL, "env-studio"));
        expect(failure.kind).toBe("wrong-environment");
      }).pipe(Effect.provide(peer.layer));
    },
  );

  it.effect("an unreadable descriptor is unreachable, not a crash", () => {
    const peer = fakePeer(() => ({ status: 200, body: { hello: "world" } }));
    return failureOf(fetchPeerDescriptor(BASE_URL)).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("unreachable")),
      Effect.provide(peer.layer),
    );
  });
});

describe("exchangePairingCredential", () => {
  it.effect("posts a form-encoded exchange for read and operate only", () => {
    const peer = fakePeer(() => ({
      status: 200,
      body: {
        access_token: "session-token",
        issued_token_type: AuthAccessTokenType,
        token_type: "Bearer",
        expires_in: 2_592_000,
        scope: AGENT_MACHINE_SCOPE,
      },
    }));
    return Effect.gen(function* () {
      const result = yield* exchangePairingCredential({
        baseUrl: BASE_URL,
        credential: "PAIRING-SECRET",
        clientLabel: "Coordinator on MacBook",
      });
      expect(result).toEqual({ token: "session-token", expiresInSeconds: 2_592_000 });

      expect(peer.requests).toHaveLength(1);
      const request = peer.requests[0]!;
      expect([request.method, request.url]).toEqual(["POST", `${BASE_URL}/oauth/token`]);
      expect(request.headers["content-type"]).toContain("application/x-www-form-urlencoded");
      const form = new URLSearchParams(request.body ?? "");
      expect(Object.fromEntries(form)).toEqual({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: "PAIRING-SECRET",
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        scope: "orchestration:read orchestration:operate",
        client_label: "Coordinator on MacBook",
      });
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("refuses a DPoP-bound token it cannot use", () => {
    const peer = fakePeer(() => ({
      status: 200,
      body: {
        access_token: "dpop-token",
        issued_token_type: AuthAccessTokenType,
        token_type: "DPoP",
        expires_in: 60,
        scope: AGENT_MACHINE_SCOPE,
      },
    }));
    return failureOf(
      exchangePairingCredential({ baseUrl: BASE_URL, credential: "c", clientLabel: "home" }),
    ).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("rejected")),
      Effect.provide(peer.layer),
    );
  });

  it.effect("a rejected credential (401) is unauthorized", () => {
    const peer = fakePeer(() => ({ status: 401, body: authInvalid }));
    return failureOf(
      exchangePairingCredential({ baseUrl: BASE_URL, credential: "used", clientLabel: "home" }),
    ).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("unauthorized")),
      Effect.provide(peer.layer),
    );
  });
});

const emptyShell = {
  snapshotSequence: 7,
  projects: [],
  threads: [],
  updatedAt: "2026-09-29T12:00:00.000Z",
};

describe("fetchPeerHostResources", () => {
  it("reports sampled free memory including zero and drops stale or future data", () => {
    const sample = {
      sampledAt: 100,
      cpuCount: 8,
      availableMemoryBytes: 0,
      totalMemoryBytes: 1024,
      cpuUtilization: null,
    };
    expect(freshPeerResources(sample, 101)).toEqual({
      availableBytes: 0,
      totalMemoryBytes: 1024,
      cpuCount: 8,
      resourcesSampledAt: 100,
    });
    expect(
      freshPeerResources(
        {
          ...sample,
          cpuUtilization: 0.42,
          diskAvailableBytes: 120_000_000_000,
          diskIoBytesPerSecond: 14_680_064,
          memoryTight: true,
        },
        101,
      ),
    ).toEqual({
      availableBytes: 0,
      totalMemoryBytes: 1024,
      cpuCount: 8,
      cpuUtilization: 0.42,
      diskAvailableBytes: 120_000_000_000,
      diskIoBytesPerSecond: 14_680_064,
      memoryTight: true,
      resourcesSampledAt: 100,
    });
    const wait = {
      projectId: "peer",
      assignmentId: "job",
      phaseId: "check",
      measurement: "CPU busy",
    };
    const scoped = { ...sample, capacityWaits: [wait] };
    const pair = { projectId: "home", peerProjectId: "peer" };
    expect(freshPeerResources(scoped, 101, [pair])?.capacityWaits).toEqual([
      { ...wait, projectId: "home" },
    ]);
    expect(freshPeerResources(scoped, 101, [])?.capacityWaits).toBeUndefined();
    expect(freshPeerResources(scoped, 101, [pair, pair])?.capacityWaits).toBeUndefined();
    expect(freshPeerResources(sample, 99)).toBeUndefined();
    expect(freshPeerResources(sample, 60_101)).toBeUndefined();
    expect(freshPeerResources({ ...sample, cpuCount: 0 }, 100)).toEqual({
      availableBytes: 0,
      totalMemoryBytes: 1024,
      resourcesSampledAt: 100,
    });
  });

  it.effect("keeps older peers without ticket support usable", () => {
    const peer = fakePeer(() => ({ status: 404, body: {} }));
    return Effect.gen(function* () {
      expect(yield* fetchPeerHostResources(BASE_URL, "token")).toBeUndefined();
      expect(peer.requests.map((request) => request.url)).toEqual([
        `${BASE_URL}/api/auth/websocket-ticket`,
      ]);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("bounds an unresponsive resource probe independently of the shell", () =>
    Effect.gen(function* () {
      const fiber = yield* fetchPeerHostResources(BASE_URL, "token").pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.never),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBeUndefined();
    }),
  );
});

describe("fetchPeerShell", () => {
  it.effect("sends the bearer token to the shell route", () => {
    const peer = fakePeer(() => ({ status: 200, body: emptyShell }));
    return Effect.gen(function* () {
      const shell = yield* fetchPeerShell(BASE_URL, "session-token");
      expect(shell.snapshotSequence).toBe(7);
      expect(peer.requests.map((r) => [r.method, r.url])).toEqual([
        ["GET", `${BASE_URL}/api/orchestration/shell`],
      ]);
      expect(peer.requests[0]!.headers["authorization"]).toBe("Bearer session-token");
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("an expired token (401) is unauthorized", () => {
    const peer = fakePeer(() => ({ status: 401, body: authInvalid }));
    return failureOf(fetchPeerShell(BASE_URL, "expired")).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("unauthorized")),
      Effect.provide(peer.layer),
    );
  });

  it.effect("a missing scope (403) is unauthorized", () => {
    const peer = fakePeer(() => ({
      status: 403,
      body: {
        _tag: "EnvironmentScopeRequiredError",
        code: "insufficient_scope",
        requiredScope: "orchestration:read",
        traceId: "trace-2",
      },
    }));
    return failureOf(fetchPeerShell(BASE_URL, "read-less")).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("unauthorized")),
      Effect.provide(peer.layer),
    );
  });

  it.effect("a peer that never answers times out after the request timeout", () =>
    Effect.gen(function* () {
      const silent = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      );
      const fiber = yield* fetchPeerShell(BASE_URL, "t").pipe(
        Effect.flip,
        Effect.provide(silent),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.sum(PEER_REQUEST_TIMEOUT, Duration.millis(1)));
      const error = yield* Fiber.join(fiber);
      expect(error.kind).toBe("timeout");
    }),
  );
});

describe("dispatchPeerCommand", () => {
  it.effect(
    "allows discovery and both slow controller reads without retrying an ambiguous start",
    () =>
      Effect.gen(function* () {
        const ready = fakePeer(
          () => ({
            status: 200,
            body: {
              checkout: true,
              gh: true,
              provider: true,
              sentry: false,
              readReplica: false,
              eas: false,
              vercel: false,
              posthog: false,
              mcp: true,
            },
          }),
          4500,
        );
        const discovery = yield* fetchPeerReadiness(BASE_URL, "token", "project", "codex").pipe(
          Effect.provide(ready.layer),
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(discovery)).provider).toBe(true);
        expect(ready.requests).toHaveLength(1);
        for (const [id, delay] of [
          ["cp-agent-message:home:first", 9000],
          ["resume", 9000],
          ["timeout", 20000],
        ] as const) {
          const peer = fakePeer(() => ({ status: 200, body: { sequence: 12 } }), delay);
          const turn = {
            type: "thread.turn.start",
            threadId: ThreadId.make("agent"),
            commandId: CommandId.make(id),
            message: {
              messageId: MessageId.make(id),
              role: "user",
              text: "start",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-09-29T12:00:00.000Z",
          } satisfies PeerCommand;
          const fiber = yield* dispatchPeerCommand(BASE_URL, "token", turn).pipe(
            Effect.provide(peer.layer),
            Effect.result,
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.sum(TURN_DISPATCH_TIMEOUT, Duration.millis(1)));
          const result = yield* Fiber.join(fiber);
          expect(result._tag === "Failure" ? result.failure.kind : "accepted").toBe(
            id === "timeout" ? "timeout" : "accepted",
          );
          yield* TestClock.adjust("20 seconds");
          expect(peer.requests).toHaveLength(1);
          expect(decodeJson(peer.requests[0]!.body!)).toMatchObject({ commandId: id });
        }
      }),
  );

  it.effect("returns the sequence the peer answered a turn with", () => {
    const peer = fakePeer(() => ({ status: 200, body: { sequence: 7 } }));
    return Effect.gen(function* () {
      const sent = yield* dispatchPeerCommand(BASE_URL, "token", {
        type: "thread.turn.start",
        commandId: CommandId.make("answer"),
        threadId: ThreadId.make("agent"),
        message: {
          messageId: MessageId.make("answer"),
          role: "user",
          text: "Yes",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: "2026-09-29T12:00:00.000Z",
      });
      expect(sent).toEqual({ sequence: 7 });
      expect(peer.requests[0]!.headers[LOOKS_UP_START_HEADER]).toBe("1");
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("never retries a manager create as an ordinary create on an older peer", () => {
    const peer = fakePeer(() => ({ status: 404, body: {} }));
    const manager = {
      machineId: "home",
      projectId: ProjectId.make("home-project"),
      creatorThreadId: ThreadId.make("coordinator"),
    };
    const create = {
      type: "thread.create",
      commandId: CommandId.make("cp-agent-create:coordinator:1"),
      threadId: ThreadId.make("agent"),
      projectId: ProjectId.make("peer"),
      title: "Review",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-09-29T12:00:00.000Z",
    } satisfies PeerCommand;
    return Effect.gen(function* () {
      yield* failureOf(dispatchPeerCommand(BASE_URL, "token", create, undefined, manager));
      expect(peer.requests.map((r) => r.url)).toEqual([
        BASE_URL + "/api/orchestration/remote-manager-create",
      ]);
      expect(decodeJson(peer.requests[0]!.body ?? "null")).toEqual({ command: create, manager });
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("launches a create with its first turn, or sends both plainly to an older peer", () => {
    const create = {
      type: "thread.create",
      commandId: CommandId.make("cp-agent-create:coordinator:2"),
      threadId: ThreadId.make("agent"),
      projectId: ProjectId.make("peer"),
      title: "Review",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-09-29T12:00:00.000Z",
    } satisfies PeerCommand;
    const turn = {
      type: "thread.turn.start",
      threadId: create.threadId,
      commandId: CommandId.make("cp-agent-message:coordinator:2"),
      message: {
        messageId: MessageId.make("cp-agent-message:coordinator:2"),
        role: "user",
        text: "start",
        attachments: [],
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: "2026-09-29T12:00:00.000Z",
    } satisfies PeerCommand;
    const LAUNCH = BASE_URL + "/api/orchestration/admitted-agent-launch";
    const launch = (layer: Layer.Layer<HttpClient.HttpClient>) =>
      dispatchPeerCommand(BASE_URL, "token", turn, undefined, undefined, create).pipe(
        Effect.provide(layer),
      );
    const refusal = (commandId: string) => ({
      status: 409,
      body: {
        _tag: "EnvironmentCapacityDeferredError",
        commandId,
        threadId: create.threadId,
        detail: "Not enough memory",
      },
    });
    return Effect.gen(function* () {
      // One request carries both commands.
      const ok = fakePeer(() => ({ status: 200, body: { sequence: 2 } }));
      yield* launch(ok.layer);
      expect(ok.requests.map((r) => r.url)).toEqual([LAUNCH]);
      expect(decodeJson(ok.requests[0]!.body ?? "null")).toEqual({ create, turn });
      // A refusal naming the create proves nothing was created.
      const refused = yield* Effect.flip(launch(fakePeer(() => refusal(create.commandId)).layer));
      expect([refused.kind, refused.code]).toEqual(["deferred", CREATE_REFUSED]);
      // A refusal naming anything else is not that proof.
      const other = yield* Effect.flip(launch(fakePeer(() => refusal("other")).layer));
      expect([other.kind, other.code]).toEqual(["unreachable", undefined]);
      // An older peer answers 404: the plain create, then the first turn, once each.
      const older = fakePeer((request) =>
        request.url === LAUNCH ? { status: 404, body: {} } : { status: 200, body: { sequence: 3 } },
      );
      yield* launch(older.layer);
      expect(older.requests.map((r) => r.url)).toEqual([
        LAUNCH,
        BASE_URL + "/api/orchestration/dispatch",
        BASE_URL + "/api/orchestration/agent-start",
      ]);
      expect(older.requests.some((r) => LOOKS_UP_START_HEADER in r.headers)).toBe(false);
    });
  });

  it.effect("never downgrades a guarded lifecycle command on an older peer", () => {
    const peer = fakePeer(() => ({ status: 404, body: {} }));
    return Effect.gen(function* () {
      yield* failureOf(
        dispatchPeerCommand(BASE_URL, "token", {
          type: "thread.settle",
          commandId: CommandId.make("cp-remote-settle:test"),
          threadId: ThreadId.make("agent"),
          agentLifecycle: {
            projectId: ProjectId.make("peer"),
            createdAt: "2026-09-29T12:00:00.000Z",
            oneOffOnly: true,
          },
        }),
      );
      expect(peer.requests.map((r) => r.url)).toEqual([
        BASE_URL + "/api/orchestration/agent-lifecycle",
      ]);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("refuses a command outside the allowlist without any HTTP call", () => {
    const peer = fakePeer(() => ({ status: 200, body: { sequence: 1 } }));
    return Effect.gen(function* () {
      for (const type of ["thread.delete", "project.delete", "project.create"]) {
        const failure = yield* failureOf(
          dispatchPeerCommand(BASE_URL, "token", command(type) as PeerCommand),
        );
        expect(failure.kind).toBe("rejected");
        expect(failure.detail).toContain(type);
      }
      assert.strictEqual(peer.requests.length, 0);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("posts an allowed command as JSON with the bearer token", () => {
    const peer = fakePeer(() => ({ status: 200, body: { sequence: 12 } }));
    const stop = {
      type: "thread.session.stop",
      commandId: CommandId.make("cp-remote:stop-1"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-09-29T12:00:00.000Z",
    } satisfies PeerCommand;
    return Effect.gen(function* () {
      yield* dispatchPeerCommand(BASE_URL, "session-token", stop);
      expect(peer.requests).toHaveLength(1);
      const request = peer.requests[0]!;
      expect([request.method, request.url]).toEqual([
        "POST",
        `${BASE_URL}/api/orchestration/dispatch`,
      ]);
      expect(request.headers["authorization"]).toBe("Bearer session-token");
      expect(decodeJson(request.body ?? "null")).toEqual(stop);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("forwards the estimate but accepts a peer whatever it echoes", () => {
    const estimate = { workload: "type check", bytes: 4096, millicores: 750 };
    const readiness = {
      checkout: true,
      gh: true,
      provider: true,
      sentry: false,
      readReplica: false,
      eas: false,
      vercel: false,
      posthog: false,
      mcp: true,
    };
    const capacity = {
      environmentId: "peer",
      expiresAt: 5000,
      headroom: 2,
      resources: {
        available: { bytes: 8192, millicores: 3000 },
        peak: { bytes: 4096, millicores: 750 },
      },
    };
    const replies = [undefined, { ...estimate, bytes: 1 }, estimate];
    const peer = fakePeer(() => ({
      status: 200,
      body: { ...readiness, capacity, estimate: replies.shift() },
    }));
    return Effect.gen(function* () {
      const probe = fetchPeerReadiness(BASE_URL, "token", "project", "codex", "model", estimate);
      expect(yield* probe).toMatchObject({ capacity });
      expect(yield* probe).toMatchObject({ capacity });
      expect(yield* probe).toMatchObject({ estimate, capacity });
      expect(
        decodeJson(new URL(peer.requests[0]!.url).searchParams.get("estimate") ?? "null"),
      ).toEqual(estimate);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("never downgrades an estimated first turn when the peer lacks its route", () => {
    const peer = fakePeer(() => ({ status: 404, body: {} }));
    const estimate = { workload: "review", bytes: 4096, millicores: 750 };
    const command = {
      type: "thread.turn.start",
      commandId: CommandId.make("cp-agent-message:home:r"),
      threadId: ThreadId.make("agent"),
      message: {
        messageId: MessageId.make("cp-agent-message:home:r"),
        role: "user",
        text: "test",
        attachments: [],
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: "2026-09-29T12:00:00.000Z",
    } satisfies PeerCommand;
    return Effect.gen(function* () {
      yield* failureOf(dispatchPeerCommand(BASE_URL, "token", command, estimate));
      yield* failureOf(
        dispatchPeerCommand(
          BASE_URL,
          "token",
          { ...command, message: { ...command.message, messageId: MessageId.make("follow-up") } },
          estimate,
        ),
      );
      expect(peer.requests.map((r) => r.url)).toEqual([
        BASE_URL + "/api/orchestration/estimated-agent-start",
      ]);
      expect(decodeJson(peer.requests[0]!.body ?? "null")).toEqual({ command, estimate });
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("uses the guarded first-turn route and keeps capacity deferrals retryable", () => {
    const commandId = CommandId.make("cp-agent-message:home:request");
    const threadId = ThreadId.make("agent");
    const peer = fakePeer(() => ({
      status: 409,
      body: {
        _tag: "EnvironmentCapacityDeferredError",
        commandId,
        threadId,
        detail: "insufficient CPU after pending demand",
      },
    }));
    return Effect.gen(function* () {
      const error = yield* failureOf(
        dispatchPeerCommand(BASE_URL, "token", {
          type: "thread.turn.start",
          commandId,
          threadId,
          message: {
            messageId: MessageId.make(commandId),
            role: "user",
            text: "test",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: "2026-09-29T12:00:00.000Z",
        }),
      );
      expect(error.kind).toBe("deferred");
      expect(peer.requests.map((r) => r.url)).toEqual([
        BASE_URL + "/api/orchestration/agent-start",
      ]);
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("only a typed refusal of the same command and thread is terminal", () =>
    Effect.gen(function* () {
      const commandId = CommandId.make("cp-remote-send:agent:peer:r");
      const threadId = ThreadId.make("agent");
      const turn = {
        type: "thread.turn.start",
        commandId,
        threadId,
        message: {
          messageId: MessageId.make(commandId),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: "2026-09-29T12:00:00.000Z",
      } satisfies PeerCommand;
      for (const [receiptId, recipient, expected] of [
        [commandId, threadId, "turn-refused"],
        ["other", threadId, "unreachable"],
        [commandId, "other", "unreachable"],
      ]) {
        const peer = fakePeer(() => ({
          status: 409,
          body: {
            _tag: "EnvironmentTurnRefusedError",
            commandId: receiptId,
            threadId: recipient,
            detail: "Peer budget exhausted.",
          },
        }));
        const failure = yield* failureOf(dispatchPeerCommand(BASE_URL, "token", turn)).pipe(
          Effect.provide(peer.layer),
        );
        expect(failure.kind).toBe(expected);
      }
    }),
  );

  it.effect("an opaque peer failure (500) is rejected", () => {
    const peer = fakePeer(() => ({
      status: 500,
      body: {
        _tag: "EnvironmentInternalError",
        code: "internal_error",
        reason: "orchestration_dispatch_failed",
        traceId: "trace-3",
      },
    }));
    return failureOf(
      dispatchPeerCommand(BASE_URL, "t", command("thread.archive") as PeerCommand),
    ).pipe(
      Effect.map((failure) => expect(failure.kind).toBe("rejected")),
      Effect.provide(peer.layer),
    );
  });
});

describe("fetchPeerThread", () => {
  it.effect("requests an older linked result page with the opaque cursor intact", () => {
    const peer = fakePeer(() => ({
      status: 404,
      body: {
        _tag: "EnvironmentResourceNotFoundError",
        code: "not_found",
        reason: "thread_not_found",
        traceId: "trace-5",
      },
    }));
    return Effect.gen(function* () {
      yield* fetchPeerThread(
        BASE_URL,
        "session-token",
        "thread-9",
        16,
        "older+/=",
        undefined,
        true,
      );
      const params = new URL(peer.requests[0]!.url).searchParams;
      expect(params.get("beforeCursor")).toBe("older+/=");
      expect(params.get("agentTurns")).toBe("true");
      expect(params.get("includeArchived")).toBe("true");
      expect(params.get("turnLimit")).toBe("16");
    }).pipe(Effect.provide(peer.layer));
  });

  it.effect("is none when the peer has no such thread", () => {
    const peer = fakePeer(() => ({
      status: 404,
      body: {
        _tag: "EnvironmentResourceNotFoundError",
        code: "not_found",
        reason: "thread_not_found",
        traceId: "trace-4",
      },
    }));
    return Effect.gen(function* () {
      const result = yield* fetchPeerThread(BASE_URL, "session-token", "thread-9", 3);
      expect(Option.isNone(result)).toBe(true);
      const url = new URL(peer.requests[0]!.url);
      expect(url.pathname).toBe("/api/orchestration/threads/thread-9");
      expect(url.searchParams.get("turnLimit")).toBe("3");
      expect(url.searchParams.get("agentTurns")).toBe("true");
      expect(peer.requests[0]!.headers["authorization"]).toBe("Bearer session-token");
    }).pipe(Effect.provide(peer.layer));
  });
});
