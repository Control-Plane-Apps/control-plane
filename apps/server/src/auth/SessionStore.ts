import {
  AuthSessionId,
  AuthAdministrativeScopes,
  AuthStandardClientScopes,
  AuthEnvironmentScopes,
  type AuthClientMetadata,
  type AuthClientSession,
  type AuthEnvironmentScope,
  type ClientSurface,
  type ServerAuthSessionMethod,
} from "@cp/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  isLinkTokenScopes,
  isRenewableLinkSubject,
  issuerAllowsRenewal,
  LINK_HOLDER_ID_PATTERN,
  LinkRenewRefusal,
  linkSubjectHolder,
  linkTokenSubject,
  retireGraceMs,
  tokenLifetimeMs,
} from "../agentMachines/linkToken.ts";
import {
  DEVICE_SESSION_GRACE,
  DEVICE_SESSION_IDLE_LIMIT,
  DEVICE_SESSION_RENEW_INTERVAL,
  DEVICE_SUBJECTS,
  isDeviceSession,
  renewsWithUse,
} from "./deviceSession.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import {
  REUSABLE_DEV_SESSION_EXPIRES_AT,
  REUSABLE_DEV_SESSION_PREFIX,
  resolveReusableDevAuth,
} from "./ReusableDevAuth.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  resolveLegacySessionCookieName,
  resolveSessionCookieName,
  signPayload,
  timingSafeEqualBase64Url,
} from "./utils.ts";

export interface IssuedSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly expiresAt: DateTime.DateTime;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
}

export interface VerifiedSession {
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  readonly expiresAt?: DateTime.DateTime;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly proofKeyThumbprint?: string;
}

export type SessionCredentialChange =
  | {
      readonly type: "clientUpserted";
      readonly clientSession: AuthClientSession;
    }
  | {
      readonly type: "clientRemoved";
      readonly sessionId: AuthSessionId;
    };

export class MalformedSessionTokenError extends Schema.TaggedError<MalformedSessionTokenError>()(
  "MalformedSessionTokenError",
  {},
) {
  override get message(): string {
    return "Malformed session token.";
  }
}

export class InvalidSessionTokenSignatureError extends Schema.TaggedError<InvalidSessionTokenSignatureError>()(
  "InvalidSessionTokenSignatureError",
  {},
) {
  override get message(): string {
    return "Invalid session token signature.";
  }
}

export class InvalidSessionTokenPayloadError extends Schema.TaggedError<InvalidSessionTokenPayloadError>()(
  "InvalidSessionTokenPayloadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Invalid session token payload.";
  }
}

export class SessionTokenExpiredError extends Schema.TaggedError<SessionTokenExpiredError>()(
  "SessionTokenExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Session token expired.";
  }
}

export class UnknownSessionTokenError extends Schema.TaggedError<UnknownSessionTokenError>()(
  "UnknownSessionTokenError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "Unknown session token.";
  }
}

export class SessionTokenRevokedError extends Schema.TaggedError<SessionTokenRevokedError>()(
  "SessionTokenRevokedError",
  {
    sessionId: AuthSessionId,
    revokedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Session token revoked.";
  }
}

export class InvalidSessionExpirationClaimError extends Schema.TaggedError<InvalidSessionExpirationClaimError>()(
  "InvalidSessionExpirationClaimError",
  {
    sessionId: AuthSessionId,
    expirationClaim: Schema.Number,
  },
) {
  override get message(): string {
    return "Invalid `exp` claim";
  }
}

export class MalformedWebSocketTokenError extends Schema.TaggedError<MalformedWebSocketTokenError>()(
  "MalformedWebSocketTokenError",
  {},
) {
  override get message(): string {
    return "Malformed websocket token.";
  }
}

export class InvalidWebSocketTokenSignatureError extends Schema.TaggedError<InvalidWebSocketTokenSignatureError>()(
  "InvalidWebSocketTokenSignatureError",
  {},
) {
  override get message(): string {
    return "Invalid websocket token signature.";
  }
}

export class InvalidWebSocketTokenPayloadError extends Schema.TaggedError<InvalidWebSocketTokenPayloadError>()(
  "InvalidWebSocketTokenPayloadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Invalid websocket token payload.";
  }
}

export class WebSocketTokenExpiredError extends Schema.TaggedError<WebSocketTokenExpiredError>()(
  "WebSocketTokenExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket token expired.";
  }
}

export class UnknownWebSocketSessionError extends Schema.TaggedError<UnknownWebSocketSessionError>()(
  "UnknownWebSocketSessionError",
  {
    sessionId: AuthSessionId,
  },
) {
  override get message(): string {
    return "Unknown websocket session.";
  }
}

export class WebSocketSessionExpiredError extends Schema.TaggedError<WebSocketSessionExpiredError>()(
  "WebSocketSessionExpiredError",
  {
    sessionId: AuthSessionId,
    expiresAt: Schema.DateTimeUtc,
    observedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket session expired.";
  }
}

export class WebSocketSessionRevokedError extends Schema.TaggedError<WebSocketSessionRevokedError>()(
  "WebSocketSessionRevokedError",
  {
    sessionId: AuthSessionId,
    revokedAt: Schema.DateTimeUtc,
  },
) {
  override get message(): string {
    return "Websocket session revoked.";
  }
}

export const SessionCredentialInvalidError = Schema.Union([
  MalformedSessionTokenError,
  InvalidSessionTokenSignatureError,
  InvalidSessionTokenPayloadError,
  SessionTokenExpiredError,
  UnknownSessionTokenError,
  SessionTokenRevokedError,
  InvalidSessionExpirationClaimError,
  MalformedWebSocketTokenError,
  InvalidWebSocketTokenSignatureError,
  InvalidWebSocketTokenPayloadError,
  WebSocketTokenExpiredError,
  UnknownWebSocketSessionError,
  WebSocketSessionExpiredError,
  WebSocketSessionRevokedError,
]);
export type SessionCredentialInvalidError = typeof SessionCredentialInvalidError.Type;
export const isSessionCredentialInvalidError = Schema.is(SessionCredentialInvalidError);

const sessionCredentialInternalErrorContext = {
  cause: Schema.Defect(),
};

export class SessionClaimsEncodingError extends Schema.TaggedError<SessionClaimsEncodingError>()(
  "SessionClaimsEncodingError",
  {
    sessionId: AuthSessionId,
    operation: Schema.Literals(["encode_session_claims", "encode_websocket_claims"]),
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to encode claims";
  }
}

export class SessionCredentialIssueError extends Schema.TaggedError<SessionCredentialIssueError>()(
  "SessionCredentialIssueError",
  {
    sessionId: Schema.optional(AuthSessionId),
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue session credential.";
  }
}

export class SessionCredentialVerificationError extends Schema.TaggedError<SessionCredentialVerificationError>()(
  "SessionCredentialVerificationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to verify session credential.";
  }
}

export class WebSocketTokenIssueError extends Schema.TaggedError<WebSocketTokenIssueError>()(
  "WebSocketTokenIssueError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to issue websocket token.";
  }
}

export class WebSocketTokenVerificationError extends Schema.TaggedError<WebSocketTokenVerificationError>()(
  "WebSocketTokenVerificationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to verify websocket token.";
  }
}

export class ActiveSessionsListError extends Schema.TaggedError<ActiveSessionsListError>()(
  "ActiveSessionsListError",
  {
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to list active sessions.";
  }
}

export class SessionRevocationError extends Schema.TaggedError<SessionRevocationError>()(
  "SessionRevocationError",
  {
    sessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke session.";
  }
}

export class OtherSessionsRevocationError extends Schema.TaggedError<OtherSessionsRevocationError>()(
  "OtherSessionsRevocationError",
  {
    currentSessionId: AuthSessionId,
    ...sessionCredentialInternalErrorContext,
  },
) {
  override get message(): string {
    return "Failed to revoke other sessions.";
  }
}

export const SessionCredentialInternalError = Schema.Union([
  SessionClaimsEncodingError,
  SessionCredentialIssueError,
  SessionCredentialVerificationError,
  WebSocketTokenIssueError,
  WebSocketTokenVerificationError,
  ActiveSessionsListError,
  SessionRevocationError,
  OtherSessionsRevocationError,
]);
export type SessionCredentialInternalError = typeof SessionCredentialInternalError.Type;

export const SessionCredentialError = Schema.Union([
  SessionCredentialInvalidError,
  SessionCredentialInternalError,
]);
export type SessionCredentialError = typeof SessionCredentialError.Type;

/** Rolls a renewal back when the parent stopped being eligible under the write lock. */
class RenewParentGone extends Schema.TaggedError<RenewParentGone>()("RenewParentGone", {}) {}
const isRenewParentGone = Schema.is(RenewParentGone);

export type LinkRenewOutcome =
  | { readonly _tag: "Renewed"; readonly issued: IssuedSession }
  | { readonly _tag: "Refused"; readonly reason: LinkRenewRefusal };
type Outcome = LinkRenewOutcome;

export class SessionStore extends Context.Service<
  SessionStore,
  {
    readonly cookieName: string;
    readonly legacyCookieName: string | undefined;
    readonly issue: (input?: {
      readonly ttl?: Duration.Duration;
      readonly subject?: string;
      readonly method?: ServerAuthSessionMethod;
      readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
      readonly client?: AuthClientMetadata;
      readonly proofKeyThumbprint?: string;
      /**
       * Atomically revoke active sessions with the same subject and method
       * before storing this session.
       */
      readonly replaceActiveForSubjectAndMethod?: boolean;
    }) => Effect.Effect<IssuedSession, SessionCredentialInternalError>;
    readonly verify: (token: string) => Effect.Effect<VerifiedSession, SessionCredentialError>;
    readonly issueWebSocketToken: (
      sessionId: AuthSessionId,
      input?: {
        readonly ttl?: Duration.Duration;
      },
    ) => Effect.Effect<
      {
        readonly token: string;
        readonly expiresAt: DateTime.DateTime;
      },
      SessionCredentialInternalError
    >;
    readonly verifyWebSocketToken: (
      token: string,
    ) => Effect.Effect<VerifiedSession, SessionCredentialError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<AuthClientSession>,
      SessionCredentialInternalError
    >;
    readonly streamChanges: Stream.Stream<SessionCredentialChange>;
    readonly revoke: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<boolean, SessionCredentialInternalError>;
    readonly revokeAllExcept: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<number, SessionCredentialInternalError>;
    /**
     * Renews a linked machine's token, once: issues a child that inherits the
     * parent's machine tag (or names `holderId` for an untagged original),
     * records the renewal so the parent never renews again, and cuts the
     * parent's stored expiry to `now + grace`. See agentMachines/linkToken.ts.
     */
    readonly renewLink: (input: {
      readonly sessionId: AuthSessionId;
      readonly holderId: string;
      readonly ttl: Duration.Duration;
      /** The holder's id for this renewal; a retry with the same id gets the same child. */
      readonly requestId?: string;
      /**
       * @internal Test seam: runs inside the transaction once the renewal ledger row
       * is written, before the parent is checked again, so a test can revoke it there.
       */
      readonly afterLock?: Effect.Effect<void>;
    }) => Effect.Effect<LinkRenewOutcome, SessionCredentialInternalError>;
    /**
     * Keeps a paired phone or desktop app signed in while its socket stays open.
     * Completes once a paired device, browsers included, is revoked or its stored
     * expiry passes, so the caller can close the socket. Never completes for any
     * other kind of session.
     */
    readonly holdDeviceSession: (sessionId: AuthSessionId) => Effect.Effect<void>;
    readonly markConnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
    readonly markDisconnected: (sessionId: AuthSessionId) => Effect.Effect<void, never>;
    readonly recordClientConnection: (
      sessionId: AuthSessionId,
      client: {
        readonly surface?: ClientSurface | undefined;
        readonly appVersion?: string | undefined;
      },
    ) => Effect.Effect<void, never>;
  }
>()("t3/auth/SessionStore") {}

const SIGNING_SECRET_NAME = "server-signing-key";
const DEFAULT_SESSION_TTL = Duration.days(30);
const DEFAULT_WEBSOCKET_TOKEN_TTL = Duration.minutes(5);
/**
 * How often an open socket looks at its session. A revoke in this process is
 * noticed at once; one made by the command line, in another process, within this.
 */
const DEVICE_SESSION_CHECK_INTERVAL = Duration.minutes(1);
const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  scopes: AuthEnvironmentScopes,
  method: Schema.Literals(["browser-session-cookie", "bearer-access-token", "dpop-access-token"]),
  jkt: Schema.optionalKey(Schema.String),
  iat: Schema.Number,
  exp: Schema.Number,
});
type SessionClaims = typeof SessionClaims.Type;

const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  iat: Schema.Number,
  exp: Schema.Number,
});
type WebSocketClaims = typeof WebSocketClaims.Type;

const decodeSessionClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionClaims));
const decodeWebSocketClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSocketClaims));

function createDefaultClientMetadata(): AuthClientMetadata {
  return {
    deviceType: "unknown",
  };
}

function toClientMetadata(record: {
  readonly label: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly deviceType: AuthClientMetadata["deviceType"];
  readonly os: string | null;
  readonly browser: string | null;
}): AuthClientMetadata {
  return {
    ...(record.label ? { label: record.label } : {}),
    ...(record.ipAddress ? { ipAddress: record.ipAddress } : {}),
    ...(record.userAgent ? { userAgent: record.userAgent } : {}),
    deviceType: record.deviceType,
    ...(record.os ? { os: record.os } : {}),
    ...(record.browser ? { browser: record.browser } : {}),
  };
}

function toAuthClientSession(input: Omit<AuthClientSession, "current">): AuthClientSession {
  return {
    ...input,
    current: false,
  };
}

export const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const sql = yield* SqlClient.SqlClient;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
  const connectedSessionsRef = yield* Ref.make(new Map<AuthSessionId, number>());
  const changesPubSub = yield* PubSub.unbounded<SessionCredentialChange>();
  const cookieInput = {
    mode: serverConfig.mode,
    port: serverConfig.port,
    host: serverConfig.host,
    instanceKey: serverConfig.stateDir,
    environmentId: yield* serverEnvironment.getEnvironmentId,
    development: serverConfig.devUrl !== undefined,
  } as const;
  const cookieName = resolveSessionCookieName(cookieInput);
  const legacyCookieName = resolveLegacySessionCookieName(cookieInput);
  const devAuth = resolveReusableDevAuth(serverConfig);
  if (devAuth) {
    yield* authSessions
      .createIfAbsent({
        sessionId: devAuth.sessionId,
        subject: "reusable-dev-token",
        scopes: AuthAdministrativeScopes,
        method: "browser-session-cookie",
        client: {
          label: "Reusable dev token",
          ipAddress: null,
          userAgent: null,
          deviceType: "unknown",
          os: null,
          browser: null,
        },
        issuedAt: yield* DateTime.now,
        expiresAt: REUSABLE_DEV_SESSION_EXPIRES_AT,
      })
      .pipe(
        Effect.mapError(
          (cause) => new SessionCredentialIssueError({ sessionId: devAuth.sessionId, cause }),
        ),
      );
  }

  // 0.0.149 renewed browsers for 180 days, which would keep their open sockets and their
  // place in the list past day 30. This only ever shortens, and requests check the signed
  // expiry anyway, so a failed write must not stop the server.
  const browserExpiryLimit = sql`strftime(
    '%Y-%m-%dT%H:%M:%fZ', issued_at, ${`+${Duration.toSeconds(DEFAULT_SESSION_TTL)} seconds`}
  )`;
  yield* sql`
    UPDATE auth_sessions
    SET expires_at = ${browserExpiryLimit}
    WHERE method = 'browser-session-cookie'
      AND ${sql.in("subject", Array.from(DEVICE_SUBJECTS))}
      AND client_device_type <> 'bot'
      AND revoked_at IS NULL
      AND expires_at > ${browserExpiryLimit}
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to shorten browser sessions renewed by an older version.").pipe(
        Effect.annotateLogs({ cause }),
      ),
    ),
  );

  const emitUpsert = (clientSession: AuthClientSession) =>
    PubSub.publish(changesPubSub, {
      type: "clientUpserted",
      clientSession,
    }).pipe(Effect.asVoid);

  const emitRemoved = (sessionId: AuthSessionId) =>
    PubSub.publish(changesPubSub, {
      type: "clientRemoved",
      sessionId,
    }).pipe(Effect.asVoid);

  /**
   * Unexpired, or a paired device that can still come back. Such a device stays listed.
   * A browser drops its cookie when the session expires, so an expired one is a copy.
   */
  const canConnect = (row: AuthSessions.AuthSessionRecord, now: DateTime.Utc) =>
    row.expiresAt.epochMilliseconds > now.epochMilliseconds ||
    (isDeviceSession(row) &&
      row.method === "bearer-access-token" &&
      row.expiresAt.epochMilliseconds >
        DateTime.subtractDuration(now, DEVICE_SESSION_GRACE).epochMilliseconds);

  const loadActiveSession = (sessionId: AuthSessionId) =>
    Effect.gen(function* () {
      const row = yield* authSessions.getById({ sessionId });
      if (Option.isNone(row) || row.value.revokedAt !== null) {
        return Option.none<AuthClientSession>();
      }

      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const connected = connectedSessions.has(row.value.sessionId);
      const now = yield* DateTime.now;
      if (!connected && !canConnect(row.value, now)) {
        return Option.none<AuthClientSession>();
      }
      return Option.some(
        toAuthClientSession({
          sessionId: row.value.sessionId,
          subject: row.value.subject,
          scopes: row.value.scopes,
          method: row.value.method,
          client: toClientMetadata(row.value.client),
          issuedAt: row.value.issuedAt,
          expiresAt: row.value.expiresAt,
          lastConnectedAt: row.value.lastConnectedAt,
          connected,
        }),
      );
    });

  const markConnected: SessionStore["Service"]["markConnected"] = (sessionId) =>
    Ref.modify(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const wasDisconnected = !next.has(sessionId);
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
      return [wasDisconnected, next] as const;
    }).pipe(
      Effect.flatMap((wasDisconnected) =>
        wasDisconnected
          ? DateTime.now.pipe(
              Effect.flatMap((lastConnectedAt) =>
                authSessions.setLastConnectedAt({
                  sessionId,
                  lastConnectedAt,
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish connected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markConnected"),
    );

  // Best-effort: connection metadata must never block or fail a connect.
  const recordClientConnection: SessionStore["Service"]["recordClientConnection"] = (
    sessionId,
    client,
  ) =>
    client.surface === undefined && client.appVersion === undefined
      ? Effect.void
      : authSessions
          .setClientConnection({
            sessionId,
            surface: client.surface ?? null,
            appVersion: client.appVersion ?? null,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to record session client connection metadata.").pipe(
                Effect.annotateLogs({ sessionId, cause }),
              ),
            ),
            Effect.withSpan("SessionStore.recordClientConnection"),
          );

  const markDisconnected: SessionStore["Service"]["markDisconnected"] = (sessionId) =>
    Ref.update(connectedSessionsRef, (current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        next.set(sessionId, remaining);
      } else {
        next.delete(sessionId);
      }
      return next;
    }).pipe(
      Effect.flatMap(() => loadActiveSession(sessionId)),
      Effect.flatMap((session) =>
        Option.isSome(session) ? emitUpsert(session.value) : emitRemoved(sessionId),
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Failed to publish disconnected-session auth update.").pipe(
          Effect.annotateLogs({
            sessionId,
            cause,
          }),
        ),
      ),
      Effect.withSpan("SessionStore.markDisconnected"),
    );

  const encodeClaims = Schema.encodeEffect(Schema.fromJsonString(SessionClaims));
  const issue: SessionStore["Service"]["issue"] = Effect.fn("SessionStore.issue")(
    function* (input) {
      const sessionId = AuthSessionId.make(
        yield* crypto.randomUUIDv4.pipe(
          Effect.mapError((cause) => new SessionCredentialIssueError({ cause })),
        ),
      );
      const issuedAt = yield* DateTime.now;
      const expiresAt = DateTime.add(issuedAt, {
        milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_SESSION_TTL),
      });
      const claims: SessionClaims = {
        v: 1,
        kind: "session",
        sid: sessionId,
        sub: input?.subject ?? "browser",
        scopes: input?.scopes ?? AuthStandardClientScopes,
        method: input?.method ?? "browser-session-cookie",
        ...(input?.proofKeyThumbprint ? { jkt: input.proofKeyThumbprint } : {}),
        iat: issuedAt.epochMilliseconds,
        exp: expiresAt.epochMilliseconds,
      };

      const encodedPayload = yield* encodeClaims(claims).pipe(
        Effect.map(base64UrlEncode),
        Effect.mapError(
          (cause) =>
            new SessionCredentialIssueError({
              sessionId,
              cause: new SessionClaimsEncodingError({
                sessionId,
                operation: "encode_session_claims",
                cause,
              }),
            }),
        ),
      );
      const signature = signPayload(encodedPayload, signingSecret);
      const client = input?.client ?? createDefaultClientMetadata();
      const sessionRecord = {
        sessionId,
        subject: claims.sub,
        scopes: claims.scopes,
        method: claims.method,
        client: {
          label: client.label ?? null,
          ipAddress: client.ipAddress ?? null,
          userAgent: client.userAgent ?? null,
          deviceType: client.deviceType,
          os: client.os ?? null,
          browser: client.browser ?? null,
        },
        issuedAt,
        expiresAt,
      } satisfies AuthSessions.CreateAuthSessionInput;
      const replacedSessionIds = yield* (
        input?.replaceActiveForSubjectAndMethod
          ? authSessions.createReplacingActive({ session: sessionRecord, revokedAt: issuedAt })
          : authSessions.create(sessionRecord).pipe(Effect.as([] as ReadonlyArray<AuthSessionId>))
      ).pipe(Effect.mapError((cause) => new SessionCredentialIssueError({ sessionId, cause })));
      if (replacedSessionIds.length > 0) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          for (const replacedSessionId of replacedSessionIds) {
            next.delete(replacedSessionId);
          }
          return next;
        });
        yield* Effect.forEach(replacedSessionIds, emitRemoved, {
          concurrency: "unbounded",
          discard: true,
        });
      }
      yield* emitUpsert(
        toAuthClientSession({
          sessionId,
          subject: claims.sub,
          scopes: claims.scopes,
          method: claims.method,
          client,
          issuedAt,
          expiresAt,
          lastConnectedAt: null,
          connected: false,
        }),
      );

      return {
        sessionId,
        token: `${encodedPayload}.${signature}`,
        method: claims.method,
        client,
        expiresAt: expiresAt,
        scopes: claims.scopes,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
      } satisfies IssuedSession;
    },
  );

  /**
   * Pushes a used device's expiry out, about once a day, unless it is a browser.
   * Returns the stored expiry now in force. Best effort: a failed write must not fail
   * the request that triggered it, and the next use tries again.
   */
  const renewDeviceSession = (row: AuthSessions.AuthSessionRecord, now: DateTime.Utc) =>
    Effect.gen(function* () {
      const expiresAt = DateTime.addDuration(now, DEVICE_SESSION_IDLE_LIMIT);
      const ifExpiresBefore = DateTime.subtractDuration(expiresAt, DEVICE_SESSION_RENEW_INTERVAL);
      const firstRenewal = DateTime.addDuration(row.issuedAt, DEVICE_SESSION_RENEW_INTERVAL);
      if (
        !renewsWithUse(row) ||
        now.epochMilliseconds < firstRenewal.epochMilliseconds ||
        row.expiresAt.epochMilliseconds >= ifExpiresBefore.epochMilliseconds
      ) {
        return row.expiresAt;
      }
      const renewed = yield* authSessions.extendExpiry({
        sessionId: row.sessionId,
        expiresAt,
        ifExpiresAfter: now,
        ifExpiresBefore,
      });
      if (renewed) return expiresAt;
      // Another request renewed it first: use the expiry that one stored.
      const current = yield* authSessions.getById({ sessionId: row.sessionId });
      return Option.isSome(current) ? current.value.expiresAt : row.expiresAt;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to renew a paired device's session.").pipe(
          Effect.annotateLogs({ sessionId: row.sessionId, cause }),
          Effect.as(row.expiresAt),
        ),
      ),
    );

  /**
   * Renews a paired device whose stored expiry passed within the grace, and returns the
   * row as it is afterwards for the caller to check. The write alone decides, on the
   * grace and on the revoke together: if it does not apply, the row is still expired or
   * revoked and gets refused, and if it fails, so does the request.
   */
  const reviveDeviceSession = (
    stored: Option.Option<AuthSessions.AuthSessionRecord>,
    now: DateTime.Utc,
  ) =>
    Effect.gen(function* () {
      if (
        Option.isNone(stored) ||
        stored.value.revokedAt !== null ||
        stored.value.expiresAt.epochMilliseconds > now.epochMilliseconds ||
        !canConnect(stored.value, now)
      ) {
        return stored;
      }
      const { sessionId } = stored.value;
      const revived = yield* authSessions.extendExpiry({
        sessionId,
        expiresAt: DateTime.addDuration(now, DEVICE_SESSION_IDLE_LIMIT),
        ifExpiresAfter: DateTime.subtractDuration(now, DEVICE_SESSION_GRACE),
        ifExpiresBefore: DateTime.addDuration(now, DEVICE_SESSION_RENEW_INTERVAL),
      });
      if (revived) {
        yield* Effect.logInfo("A paired device came back shortly after its sign-in expired.").pipe(
          Effect.annotateLogs({ sessionId }),
        );
      }
      return yield* authSessions.getById({ sessionId });
    });

  const holdDeviceSession: SessionStore["Service"]["holdDeviceSession"] = (sessionId) => {
    // A failed read says nothing about the session, so it is `None` and tried again later.
    const read = authSessions.getById({ sessionId }).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to check a connected device's session.").pipe(
          Effect.annotateLogs({ sessionId, cause }),
          Effect.as(Option.none()),
        ),
      ),
    );
    return Effect.gen(function* () {
      // What kind of session this is never changes, so the others wait here without
      // a subscription that nobody would read from.
      let first = yield* read;
      while (Option.isNone(first)) {
        yield* Effect.sleep(DEVICE_SESSION_CHECK_INTERVAL);
        first = yield* read;
      }
      if (Option.isSome(first.value) && !isDeviceSession(first.value.value)) {
        return yield* Effect.never;
      }
      // Subscribed before the next look, so a revoke in between is not missed.
      const changes = yield* PubSub.subscribe(changesPubSub);
      const removed = PubSub.take(changes).pipe(
        Effect.repeat({
          until: (change) => change.type === "clientRemoved" && change.sessionId === sessionId,
        }),
      );
      for (;;) {
        const row = yield* read;
        if (Option.isSome(row)) {
          if (Option.isNone(row.value)) return;
          const session = row.value.value;
          const now = yield* DateTime.now;
          if (
            session.revokedAt !== null ||
            session.expiresAt.epochMilliseconds <= now.epochMilliseconds
          ) {
            return;
          }
          yield* renewDeviceSession(session, now);
        }
        yield* removed.pipe(Effect.timeoutOption(DEVICE_SESSION_CHECK_INTERVAL));
      }
    }).pipe(Effect.scoped, Effect.withSpan("SessionStore.holdDeviceSession"));
  };

  const verify: SessionStore["Service"]["verify"] = Effect.fn("SessionStore.verify")(
    function* (token) {
      if (devAuth?.matches(token)) {
        const row = yield* authSessions
          .getById({ sessionId: devAuth.sessionId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SessionCredentialVerificationError({ sessionId: devAuth.sessionId, cause }),
            ),
          );
        if (Option.isNone(row)) {
          return yield* new UnknownSessionTokenError({ sessionId: devAuth.sessionId });
        }
        if (row.value.revokedAt !== null) {
          return yield* new SessionTokenRevokedError({
            sessionId: devAuth.sessionId,
            revokedAt: row.value.revokedAt,
          });
        }
        const observedAt = yield* DateTime.now;
        if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
          return yield* new SessionTokenExpiredError({
            sessionId: devAuth.sessionId,
            expiresAt: row.value.expiresAt,
            observedAt,
          });
        }
        return {
          sessionId: row.value.sessionId,
          token,
          method: row.value.method,
          client: toClientMetadata(row.value.client),
          expiresAt: row.value.expiresAt,
          subject: row.value.subject,
          scopes: row.value.scopes,
        } satisfies VerifiedSession;
      }
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) {
        return yield* new MalformedSessionTokenError({});
      }

      const expectedSignature = signPayload(encodedPayload, signingSecret);
      if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
        return yield* new InvalidSessionTokenSignatureError({});
      }

      const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.mapError((cause) => new InvalidSessionTokenPayloadError({ cause })),
      );

      const observedAt = yield* DateTime.now;
      const expiresAt = DateTime.make(claims.exp);
      if (Option.isNone(expiresAt)) {
        return yield* new InvalidSessionExpirationClaimError({
          sessionId: claims.sid,
          expirationClaim: claims.exp,
        });
      }

      const row = yield* authSessions.getById({ sessionId: claims.sid }).pipe(
        Effect.flatMap((stored) => reviveDeviceSession(stored, observedAt)),
        Effect.mapError(
          (cause) => new SessionCredentialVerificationError({ sessionId: claims.sid, cause }),
        ),
      );
      const renews = Option.isSome(row) && renewsWithUse(row.value);
      // A session that renews outlives its signed expiry: its stored one, checked below, decides.
      if (!renews && claims.exp <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt: expiresAt.value,
          observedAt,
        });
      }
      if (Option.isNone(row)) {
        return yield* new UnknownSessionTokenError({ sessionId: claims.sid });
      }
      if (row.value.revokedAt !== null) {
        return yield* new SessionTokenRevokedError({
          sessionId: claims.sid,
          revokedAt: row.value.revokedAt,
        });
      }
      // The stored expiry can be earlier than the signed one: a renewed link token's grace ends there.
      if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
        return yield* new SessionTokenExpiredError({
          sessionId: claims.sid,
          expiresAt: row.value.expiresAt,
          observedAt,
        });
      }

      return {
        sessionId: claims.sid,
        token,
        method: claims.method,
        client: toClientMetadata(row.value.client),
        expiresAt: renews ? yield* renewDeviceSession(row.value, observedAt) : expiresAt.value,
        subject: claims.sub,
        scopes: claims.scopes,
        ...(claims.jkt ? { proofKeyThumbprint: claims.jkt } : {}),
      } satisfies VerifiedSession;
    },
  );

  const encodeWsClaims = Schema.encodeEffect(Schema.fromJsonString(WebSocketClaims));
  const issueWebSocketToken: SessionStore["Service"]["issueWebSocketToken"] = Effect.fn(
    "SessionStore.issueWebSocketToken",
  )(function* (sessionId, input) {
    const issuedAt = yield* DateTime.now;
    const expiresAt = DateTime.add(issuedAt, {
      milliseconds: Duration.toMillis(input?.ttl ?? DEFAULT_WEBSOCKET_TOKEN_TTL),
    });
    const claims: WebSocketClaims = {
      v: 1,
      kind: "websocket",
      sid: sessionId,
      iat: issuedAt.epochMilliseconds,
      exp: expiresAt.epochMilliseconds,
    };
    const encodedPayload = yield* encodeWsClaims(claims).pipe(
      Effect.map(base64UrlEncode),
      Effect.mapError(
        (cause) =>
          new WebSocketTokenIssueError({
            sessionId,
            cause: new SessionClaimsEncodingError({
              sessionId,
              operation: "encode_websocket_claims",
              cause,
            }),
          }),
      ),
    );
    const signature = signPayload(encodedPayload, signingSecret);
    return {
      token: `${encodedPayload}.${signature}`,
      expiresAt,
    };
  });

  const verifyWebSocketToken: SessionStore["Service"]["verifyWebSocketToken"] = Effect.fn(
    "SessionStore.verifyWebSocketToken",
  )(function* (token) {
    const [encodedPayload, signature] = token.split(".");
    if (!encodedPayload || !signature) {
      return yield* new MalformedWebSocketTokenError({});
    }

    const expectedSignature = signPayload(encodedPayload, signingSecret);
    if (!timingSafeEqualBase64Url(signature, expectedSignature)) {
      return yield* new InvalidWebSocketTokenSignatureError({});
    }

    const claims = yield* decodeWebSocketClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(
      Effect.mapError((cause) => new InvalidWebSocketTokenPayloadError({ cause })),
    );
    if (claims.sid.startsWith(REUSABLE_DEV_SESSION_PREFIX) && claims.sid !== devAuth?.sessionId) {
      return yield* new UnknownWebSocketSessionError({ sessionId: claims.sid });
    }

    const observedAt = yield* DateTime.now;
    const expiresAt = DateTime.make(claims.exp);
    if (Option.isNone(expiresAt)) {
      return yield* new InvalidSessionExpirationClaimError({
        sessionId: claims.sid,
        expirationClaim: claims.exp,
      });
    }
    if (claims.exp <= observedAt.epochMilliseconds) {
      return yield* new WebSocketTokenExpiredError({
        sessionId: claims.sid,
        expiresAt: expiresAt.value,
        observedAt,
      });
    }

    const row = yield* authSessions
      .getById({ sessionId: claims.sid })
      .pipe(
        Effect.mapError(
          (cause) => new WebSocketTokenVerificationError({ sessionId: claims.sid, cause }),
        ),
      );
    if (Option.isNone(row)) {
      return yield* new UnknownWebSocketSessionError({ sessionId: claims.sid });
    }
    if (row.value.expiresAt.epochMilliseconds <= observedAt.epochMilliseconds) {
      return yield* new WebSocketSessionExpiredError({
        sessionId: claims.sid,
        expiresAt: row.value.expiresAt,
        observedAt,
      });
    }
    if (row.value.revokedAt !== null) {
      return yield* new WebSocketSessionRevokedError({
        sessionId: claims.sid,
        revokedAt: row.value.revokedAt,
      });
    }

    return {
      sessionId: row.value.sessionId,
      token,
      method: row.value.method,
      client: toClientMetadata(row.value.client),
      expiresAt: row.value.expiresAt,
      subject: row.value.subject,
      scopes: row.value.scopes,
    } satisfies VerifiedSession;
  });

  const listActive: SessionStore["Service"]["listActive"] = Effect.fn("SessionStore.listActive")(
    function* () {
      const now = yield* DateTime.now;
      const connectedSessions = yield* Ref.get(connectedSessionsRef);
      const rows = yield* authSessions.listActive({
        expiresAfter: DateTime.subtractDuration(now, DEVICE_SESSION_GRACE),
        connectedSessionIds: Array.from(connectedSessions.keys()),
      });
      const listed = rows.filter(
        (row) => connectedSessions.has(row.sessionId) || canConnect(row, now),
      );

      return listed.map((row) =>
        toAuthClientSession({
          sessionId: row.sessionId,
          subject: row.subject,
          scopes: row.scopes,
          method: row.method,
          client: toClientMetadata(row.client),
          issuedAt: row.issuedAt,
          expiresAt: row.expiresAt,
          lastConnectedAt: row.lastConnectedAt,
          connected: connectedSessions.has(row.sessionId),
        }),
      );
    },
    Effect.mapError((cause) => new ActiveSessionsListError({ cause })),
  );

  const revoke: SessionStore["Service"]["revoke"] = Effect.fn("SessionStore.revoke")(
    function* (sessionId) {
      const revokedAt = yield* DateTime.now;
      const revoked = yield* authSessions
        .revoke({
          sessionId,
          revokedAt,
        })
        .pipe(Effect.mapError((cause) => new SessionRevocationError({ sessionId, cause })));
      if (revoked) {
        yield* Ref.update(connectedSessionsRef, (current) => {
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
        yield* emitRemoved(sessionId);
      }
      return revoked;
    },
  );

  /** The exact token an existing session was issued with: its claims are all in the row. */
  const reissue = (row: AuthSessions.AuthSessionRecord) =>
    Effect.gen(function* () {
      const claims: SessionClaims = {
        v: 1,
        kind: "session",
        sid: row.sessionId,
        sub: row.subject,
        scopes: row.scopes,
        method: row.method,
        iat: row.issuedAt.epochMilliseconds,
        exp: row.expiresAt.epochMilliseconds,
      };
      const encodedPayload = yield* encodeClaims(claims).pipe(
        Effect.map(base64UrlEncode),
        Effect.mapError(
          (cause) => new SessionCredentialIssueError({ sessionId: row.sessionId, cause }),
        ),
      );
      return {
        sessionId: row.sessionId,
        token: `${encodedPayload}.${signPayload(encodedPayload, signingSecret)}`,
        method: row.method,
        client: toClientMetadata(row.client),
        expiresAt: row.expiresAt,
        scopes: row.scopes,
      } satisfies IssuedSession;
    });

  const renewLink: SessionStore["Service"]["renewLink"] = (input) =>
    Effect.gen(function* () {
      const refuse = (reason: LinkRenewRefusal): Outcome => ({ _tag: "Refused", reason });
      const fail = (cause: unknown) =>
        new SessionCredentialIssueError({ sessionId: input.sessionId, cause });
      const now = yield* DateTime.now;
      const nowMs = now.epochMilliseconds;
      /** Not revoked, not expired, and still a bearer machine-link token with link scopes. */
      const eligible = (candidate: Option.Option<AuthSessions.AuthSessionRecord>) =>
        Option.isSome(candidate) &&
        candidate.value.revokedAt === null &&
        candidate.value.expiresAt.epochMilliseconds > nowMs &&
        candidate.value.method === "bearer-access-token" &&
        isLinkTokenScopes(candidate.value.scopes) &&
        isRenewableLinkSubject(candidate.value.subject);
      const row = yield* authSessions
        .getById({ sessionId: input.sessionId })
        .pipe(Effect.mapError(fail));
      if (!eligible(row) || Option.isNone(row)) {
        return refuse(LinkRenewRefusal.notRenewable);
      }
      const parent = row.value;
      const issuedAtMs = parent.issuedAt.epochMilliseconds;
      const expiresAtMs = parent.expiresAt.epochMilliseconds;
      if (!issuerAllowsRenewal({ subject: parent.subject, issuedAtMs, expiresAtMs, nowMs })) {
        return refuse(LinkRenewRefusal.tooEarly);
      }
      // The child keeps the parent's machine tag; only an untagged original may name its holder.
      const subject =
        linkSubjectHolder(parent.subject) !== null
          ? parent.subject
          : LINK_HOLDER_ID_PATTERN.test(input.holderId)
            ? linkTokenSubject(input.holderId)
            : null;
      if (subject === null) return refuse(LinkRenewRefusal.notRenewable);
      const graceEndsAt = DateTime.formatIso(
        DateTime.makeUnsafe(
          Math.min(
            expiresAtMs,
            nowMs + retireGraceMs(tokenLifetimeMs({ issuedAtMs, expiresAtMs })),
          ),
        ),
      );
      const nowIso = DateTime.formatIso(now);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const claimed = yield* sql<{ readonly parent: string }>`
              INSERT INTO agent_machine_link_renewals (
                parent_session_id, child_session_id, request_id, renewed_at
              )
              VALUES (${input.sessionId}, '', ${input.requestId ?? null}, ${nowIso})
              ON CONFLICT (parent_session_id) DO NOTHING
              RETURNING parent_session_id AS "parent"
            `;
            if (input.afterLock !== undefined) yield* input.afterLock;
            // Check the parent again under the transaction's write lock: a revoke or expiry that
            // landed after the first read must stop the renewal. A renewal that wrote the ledger
            // rolls it back; a replay just refuses.
            const current = yield* authSessions.getById({ sessionId: input.sessionId });
            if (
              !eligible(current) ||
              Option.isNone(current) ||
              current.value.subject !== parent.subject
            ) {
              if (claimed.length > 0) return yield* new RenewParentGone({});
              return refuse(LinkRenewRefusal.notRenewable);
            }
            if (claimed.length === 0) {
              // Renewed already. A retry of the same request (same random request id) inside the
              // parent's grace (we only got here because it still verifies) gets the same child:
              // its answer was lost, and that must not cost the link. Any other request, such as
              // a second copy of the token, is refused, so the real holder still notices a thief.
              // Never a second, different child.
              const ledger = yield* sql<{
                readonly child: string;
                readonly requestId: string | null;
              }>`
                SELECT child_session_id AS "child", request_id AS "requestId"
                FROM agent_machine_link_renewals
                WHERE parent_session_id = ${input.sessionId}
              `;
              const childId = ledger[0]?.child;
              const sameRequest =
                input.requestId !== undefined && ledger[0]?.requestId === input.requestId;
              if (!sameRequest || childId === undefined || childId.length === 0) {
                return refuse(LinkRenewRefusal.alreadyRenewed);
              }
              const child = yield* authSessions.getById({
                sessionId: AuthSessionId.make(childId),
              });
              if (
                Option.isNone(child) ||
                child.value.revokedAt !== null ||
                child.value.expiresAt.epochMilliseconds <= nowMs
              ) {
                return refuse(LinkRenewRefusal.alreadyRenewed);
              }
              return {
                _tag: "Renewed",
                issued: yield* reissue(child.value),
              } satisfies Outcome;
            }
            const issued = yield* issue({
              subject,
              method: "bearer-access-token",
              scopes: parent.scopes,
              client: {
                ...(parent.client.label === null ? {} : { label: parent.client.label }),
                deviceType: "bot",
              },
              ttl: input.ttl,
            });
            yield* sql`
              UPDATE agent_machine_link_renewals
              SET child_session_id = ${issued.sessionId}
              WHERE parent_session_id = ${input.sessionId}
            `;
            yield* sql`
              UPDATE auth_sessions
              SET expires_at = ${graceEndsAt}
              WHERE session_id = ${input.sessionId}
                AND expires_at > ${graceEndsAt}
            `;
            return { _tag: "Renewed", issued } satisfies Outcome;
          }),
        )
        .pipe(
          Effect.catchIf(isRenewParentGone, () =>
            Effect.succeed(refuse(LinkRenewRefusal.notRenewable)),
          ),
          Effect.mapError(fail),
        );
    }).pipe(Effect.withSpan("SessionStore.renewLink"));

  const revokeAllExcept: SessionStore["Service"]["revokeAllExcept"] = Effect.fn(
    "SessionStore.revokeAllExcept",
  )(function* (sessionId) {
    const revokedAt = yield* DateTime.now;
    const revokedSessionIds = yield* authSessions
      .revokeAllExcept({
        currentSessionId: sessionId,
        revokedAt,
      })
      .pipe(
        Effect.mapError(
          (cause) => new OtherSessionsRevocationError({ currentSessionId: sessionId, cause }),
        ),
      );
    if (revokedSessionIds.length > 0) {
      yield* Ref.update(connectedSessionsRef, (current) => {
        const next = new Map(current);
        for (const revokedSessionId of revokedSessionIds) {
          next.delete(revokedSessionId);
        }
        return next;
      });
      yield* Effect.forEach(
        revokedSessionIds,
        (revokedSessionId) => emitRemoved(revokedSessionId),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }
    return revokedSessionIds.length;
  });

  return SessionStore.of({
    cookieName,
    legacyCookieName,
    issue,
    verify,
    issueWebSocketToken,
    verifyWebSocketToken,
    listActive,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    revoke,
    revokeAllExcept,
    renewLink,
    holdDeviceSession,
    markConnected,
    markDisconnected,
    recordClientConnection,
  });
});

export const layer = Layer.effect(SessionStore, make).pipe(Layer.provideMerge(AuthSessions.layer));
