import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes, EnvironmentId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const environmentLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("issuer")),
});

const layer = SessionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(environmentLayer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cp-device-renewal-test-" })),
);

/** Everything a store needs, so a test can start several on one database, as restarts do. */
const databaseLayer = Layer.mergeAll(
  SqlitePersistenceMemory,
  ServerSecretStore.layer,
  environmentLayer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cp-device-renewal-test-" })),
);
const startServer = SessionStore.SessionStore.pipe(Effect.provide(Layer.fresh(SessionStore.layer)));

type IssueInput = NonNullable<Parameters<SessionStore.SessionStore["Service"]["issue"]>[0]>;

/** What a phone gets when it exchanges a normal pairing link. */
const pairPhone = (overrides?: IssueInput) =>
  Effect.gen(function* () {
    const store = yield* SessionStore.SessionStore;
    return yield* store.issue({
      subject: "one-time-token",
      method: "bearer-access-token",
      scopes: AuthStandardClientScopes,
      client: { label: "iPhone", deviceType: "mobile" },
      ...overrides,
    });
  });

const outcome = (token: string) =>
  Effect.gen(function* () {
    const store = yield* SessionStore.SessionStore;
    return yield* store.verify(token).pipe(
      Effect.map((session) => session.scopes),
      Effect.catch((error) => Effect.succeed(error._tag)),
    );
  });

/** The stored lifetime: expiry counted from when the session was issued. */
const storedLifetime = (sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly issuedAt: string; readonly expiresAt: string }>`
      SELECT issued_at AS "issuedAt", expires_at AS "expiresAt" FROM auth_sessions WHERE session_id = ${sessionId}
    `;
    return Date.parse(rows[0]!.expiresAt) - Date.parse(rows[0]!.issuedAt);
  });

const days = (count: number) => Duration.toMillis(Duration.days(count));

/** Leaves a browser as 0.0.149 did when it was last used on the given day. */
const renewedByOldVersion = (browser: SessionStore.IssuedSession, lastUsedOnDay: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Paired for 30 days, then given 180 from its last use.
    const expiresAt = DateTime.formatIso(
      DateTime.add(browser.expiresAt, { days: lastUsedOnDay + 180 - 30 }),
    );
    yield* sql`
      UPDATE auth_sessions SET expires_at = ${expiresAt} WHERE session_id = ${browser.sessionId}
    `;
  });

/** Wraps the real repository, so a test can count renewals or step in just before one. */
const layerWithExtend = (
  wrap: (
    extend: AuthSessions.AuthSessionRepository["Service"]["extendExpiry"],
    repository: AuthSessions.AuthSessionRepository["Service"],
  ) => AuthSessions.AuthSessionRepository["Service"]["extendExpiry"],
) =>
  Layer.effect(SessionStore.SessionStore, SessionStore.make).pipe(
    Layer.provide(
      Layer.effect(
        AuthSessions.AuthSessionRepository,
        Effect.map(AuthSessions.make, (repository) => ({
          ...repository,
          extendExpiry: wrap(repository.extendExpiry, repository),
        })),
      ),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(environmentLayer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cp-device-renewal-test-" })),
  );

it.layer(NodeServices.layer)("SessionStore device renewal", (it) => {
  it.effect("a used phone outlives the expiry signed into its token, scopes unchanged", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      // Used on day 29 of the original 30, then every 100 days for over a year.
      yield* TestClock.adjust(Duration.days(29));
      expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
      for (let use = 0; use < 4; use += 1) {
        yield* TestClock.adjust(Duration.days(100));
        expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a paired desktop app and the startup link's administrator renew too", () =>
    Effect.gen(function* () {
      const desktop = yield* pairPhone({ client: { deviceType: "desktop" } });
      const administrator = yield* pairPhone({
        subject: "administrative-bootstrap",
        scopes: [...AuthStandardClientScopes, "access:read", "access:write", "relay:write"],
      });
      yield* TestClock.adjust(Duration.days(1));
      for (const session of [desktop, administrator]) yield* outcome(session.token);
      yield* TestClock.adjust(Duration.days(100));
      expect(yield* outcome(desktop.token)).toEqual(desktop.scopes);
      expect(yield* outcome(administrator.token)).toEqual(administrator.scopes);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["one-time-token", "administrative-bootstrap"])(
    "a browser paired through %s is refused after 30 days, however often it is used",
    (subject) =>
      Effect.gen(function* () {
        const store = yield* SessionStore.SessionStore;
        const browser = yield* pairPhone({ subject, method: "browser-session-cookie" });
        for (let day = 1; day < 30; day += 1) {
          yield* TestClock.adjust(Duration.days(1));
          const session = yield* store.verify(browser.token);
          expect(session.expiresAt!.epochMilliseconds).toBe(browser.expiresAt.epochMilliseconds);
        }
        expect(yield* storedLifetime(browser.sessionId)).toBe(days(30));
        yield* TestClock.adjust(Duration.days(1));
        expect(yield* outcome(browser.token)).toBe("SessionTokenExpiredError");
        expect(yield* storedLifetime(browser.sessionId)).toBe(days(30));
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a browser renewed by 0.0.149 is refused after day 30 and can still be revoked", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const browser = yield* pairPhone({ method: "browser-session-cookie" });
      yield* renewedByOldVersion(browser, 20);
      yield* TestClock.adjust(Duration.millis(days(30) - 1));
      expect(yield* outcome(browser.token)).toEqual(browser.scopes);
      const socket = yield* store.holdDeviceSession(browser.sessionId).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(1));
      expect(yield* outcome(browser.token)).toBe("SessionTokenExpiredError");
      expect(yield* storedLifetime(browser.sessionId)).toBe(days(200));

      // It stays listed until its stored expiry, and a socket opened earlier stays up.
      expect((yield* store.listActive()).map((session) => session.sessionId)).toEqual([
        browser.sessionId,
      ]);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(socket.pollUnsafe()).toBeUndefined();
      expect(yield* store.revoke(browser.sessionId)).toBe(true);
      yield* Fiber.join(socket);
      expect(yield* store.listActive()).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a ticket does not carry a browser renewed by 0.0.149 past day 30", () =>
    Effect.gen(function* () {
      const old = yield* startServer;
      const browser = yield* pairPhone({ method: "browser-session-cookie" }).pipe(
        Effect.provideService(SessionStore.SessionStore, old),
      );
      yield* renewedByOldVersion(browser, 20);
      yield* TestClock.adjust(Duration.millis(days(30) - Duration.toMillis("1 minute")));

      const store = yield* startServer;
      const ticket = yield* store.issueWebSocketToken(browser.sessionId);
      expect((yield* store.verifyWebSocketToken(ticket.token)).sessionId).toBe(browser.sessionId);
      const socket = yield* store.holdDeviceSession(browser.sessionId).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.minutes(1));
      // The ticket itself is good for four more minutes.
      const refused = yield* Effect.flip(store.verifyWebSocketToken(ticket.token));
      expect(refused._tag).toBe("WebSocketSessionExpiredError");
      expect(yield* store.listActive()).toEqual([]);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(socket.pollUnsafe()).toBeDefined();
      yield* Fiber.interrupt(socket);
    }).pipe(Effect.provide(databaseLayer)),
  );

  it.effect("starting up shortens only browsers renewed by 0.0.149, and only once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const old = yield* startServer;
      const pair = (input?: IssueInput) =>
        pairPhone(input).pipe(Effect.provideService(SessionStore.SessionStore, old));
      const rows = sql<{ readonly sessionId: string; readonly expiresAt: string }>`
        SELECT session_id AS "sessionId", expires_at AS "expiresAt", subject, scopes, method,
          issued_at AS "issuedAt", revoked_at AS "revokedAt"
        FROM auth_sessions ORDER BY session_id
      `;
      const cookie = { method: "browser-session-cookie" } as const;
      const renewed = [
        yield* pair(cookie),
        yield* pair({ ...cookie, subject: "administrative-bootstrap" }),
      ];
      const revoked = yield* pair(cookie);
      const untouched = [
        revoked,
        yield* pair(),
        yield* pair({ client: { deviceType: "desktop" } }),
        yield* pair({ subject: "agent-machine:env-macbook" }),
        yield* pair({ ...cookie, subject: "agent-machine-link" }),
        yield* pair({ ...cookie, subject: "reusable-dev-token" }),
        yield* pair({ ...cookie, subject: "cli-issued-session" }),
        yield* pair({ ...cookie, subject: "desktop-bootstrap" }),
        yield* pair({ ...cookie, client: { deviceType: "bot" } }),
        yield* pair({ method: "dpop-access-token", proofKeyThumbprint: "key" }),
      ];
      for (const session of [...renewed, ...untouched]) yield* renewedByOldVersion(session, 20);
      yield* old.revoke(revoked.sessionId);
      // These already end on time or sooner, so nothing may move them later.
      yield* pair(cookie);
      yield* pair({ ...cookie, ttl: Duration.days(3) });

      const before = yield* rows;
      const store = yield* startServer;
      const after = yield* rows;
      const limits = new Map<string, string>(
        renewed.map((session) => [session.sessionId, DateTime.formatIso(session.expiresAt)]),
      );
      expect(after).toEqual(
        before.map((row) => ({ ...row, expiresAt: limits.get(row.sessionId) ?? row.expiresAt })),
      );
      expect(after).not.toEqual(before);
      yield* startServer;
      expect(yield* rows).toEqual(after);

      const refused = yield* Effect.flip(store.verify(revoked.token));
      expect(refused._tag).toBe("SessionTokenRevokedError");
    }).pipe(Effect.provide(databaseLayer)),
  );

  it.effect("a browser's open socket does not renew it and closes when it expires", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const browser = yield* pairPhone({ method: "browser-session-cookie" });
      yield* TestClock.adjust(Duration.days(29));
      const socket = yield* store.holdDeviceSession(browser.sessionId).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.hours(23));
      expect(yield* storedLifetime(browser.sessionId)).toBe(days(30));
      expect(socket.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.hours(1));
      yield* Fiber.join(socket);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a device unused for 180 days is signed out and cannot renew itself", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(1));
      yield* outcome(phone.token);
      yield* TestClock.adjust(Duration.millis(days(180) - 1));
      expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
      yield* TestClock.adjust(Duration.days(185));
      const expiry = yield* storedLifetime(phone.sessionId);
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
      yield* store.holdDeviceSession(phone.sessionId);
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
      expect(yield* storedLifetime(phone.sessionId)).toBe(expiry);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a session used only on its first day, like each SSH connection, ends after 30", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.hours(23));
      expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
      expect(yield* storedLifetime(phone.sessionId)).toBe(days(30));
      yield* TestClock.adjust(Duration.days(35));
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a token never used after pairing still ends after 30 days and the grace", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(35));
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("writes at most once a day, however many requests arrive at once", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const renewals = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const phone = yield* pairPhone();
        yield* TestClock.adjust(Duration.days(1));
        const burst = Effect.all(
          Array.from({ length: 20 }, () => outcome(phone.token)),
          { concurrency: "unbounded" },
        );
        expect(yield* burst).toEqual(Array.from({ length: 20 }, () => AuthStandardClientScopes));
        expect(yield* Ref.get(renewals)).toBe(1);

        const attempted = yield* Ref.get(attempts);
        yield* TestClock.adjust(Duration.hours(23));
        yield* burst;
        expect(yield* Ref.get(attempts)).toBe(attempted);

        yield* TestClock.adjust(Duration.hours(2));
        yield* burst;
        expect(yield* Ref.get(renewals)).toBe(2);
      }).pipe(
        Effect.provide(
          layerWithExtend(
            (extend) => (input) =>
              Ref.update(attempts, (count) => count + 1).pipe(
                Effect.andThen(extend(input)),
                Effect.tap((renewed) =>
                  renewed ? Ref.update(renewals, (count) => count + 1) : Effect.void,
                ),
              ),
          ),
        ),
      );
    }),
  );

  it.effect("a revoke that lands during a renewal wins", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(5));
      const before = yield* storedLifetime(phone.sessionId);
      yield* outcome(phone.token);
      expect(yield* storedLifetime(phone.sessionId)).toBe(before);
      expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
      yield* TestClock.adjust(Duration.days(1));
      expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
    }).pipe(
      Effect.provide(
        layerWithExtend(
          (extend, repository) => (input) =>
            repository
              .revoke({ sessionId: input.sessionId, revokedAt: input.ifExpiresAfter })
              .pipe(Effect.andThen(extend(input))),
        ),
      ),
    ),
  );

  it.effect("a failed renewal does not fail the request, and the next use retries", () =>
    Effect.gen(function* () {
      const failing = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const phone = yield* pairPhone();
        yield* TestClock.adjust(Duration.days(1));
        expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
        expect(yield* storedLifetime(phone.sessionId)).toBe(days(30));
        yield* Ref.set(failing, false);
        yield* outcome(phone.token);
        expect(yield* storedLifetime(phone.sessionId)).toBe(days(181));
      }).pipe(
        Effect.provide(
          layerWithExtend(
            (extend) => (input) =>
              Effect.flatMap(Ref.get(failing), (fail) =>
                fail
                  ? Effect.fail(new PersistenceSqlError({ operation: "test", detail: "busy" }))
                  : extend(input),
              ),
          ),
        ),
      );
    }),
  );

  it.effect("a session from before the update survives a restart and renews", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cp-device-restart-" });
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
        baseDirIsExplicit: true,
      });
      yield* ServerConfig.ensureServerDirectories(paths);
      const server = () =>
        SessionStore.layer.pipe(
          Layer.provideMerge(Layer.fresh(makeSqlitePersistenceLive(paths.dbPath))),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(environmentLayer),
          Layer.provide(
            Layer.effect(
              ServerConfig.ServerConfig,
              Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...paths, baseDir })),
            ).pipe(
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "cp-device-restart-" }),
              ),
            ),
          ),
        );
      // Issued with the fixed 30 days and never renewed, as older versions left it.
      const phone = yield* pairPhone().pipe(Effect.provide(server()));
      yield* TestClock.adjust(Duration.days(20));
      expect(yield* outcome(phone.token).pipe(Effect.provide(server()))).toEqual(
        AuthStandardClientScopes,
      );
      yield* TestClock.adjust(Duration.days(100));
      expect(yield* outcome(phone.token).pipe(Effect.provide(server()))).toEqual(
        AuthStandardClientScopes,
      );
    }),
  );

  it.effect("one open socket keeps moving the expiry out without any other request", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const phone = yield* pairPhone();
      const socket = yield* store.holdDeviceSession(phone.sessionId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      // Never less than 179 days left on any day, so no number of weeks can use it up.
      for (let day = 1; day <= 5; day += 1) {
        yield* TestClock.adjust(Duration.days(1));
        const lifetime = yield* storedLifetime(phone.sessionId);
        expect(lifetime - days(day)).toBeGreaterThanOrEqual(days(179));
        expect(lifetime - days(day)).toBeLessThanOrEqual(days(180));
      }
      expect(socket.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(socket);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["revoke", "bearer-access-token"],
    ["revokeAllExcept", "bearer-access-token"],
    ["revoke", "browser-session-cookie"],
    ["revokeAllExcept", "browser-session-cookie"],
  ] as const)(
    "%s ends the open socket of a %s at once, without waiting for the next check",
    ([operation, method]) =>
      Effect.gen(function* () {
        const store = yield* SessionStore.SessionStore;
        const phone = yield* pairPhone({ method });
        const other = yield* pairPhone({ method });
        const ended = yield* Deferred.make<void>();
        yield* store
          .holdDeviceSession(phone.sessionId)
          .pipe(Effect.andThen(Deferred.succeed(ended, undefined)), Effect.forkChild);
        const kept = yield* store.holdDeviceSession(other.sessionId).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* operation === "revoke"
          ? store.revoke(phone.sessionId)
          : store.revokeAllExcept(other.sessionId);
        // The test clock never moves, so only the revoke itself can end the wait.
        yield* Deferred.await(ended);
        expect(kept.pollUnsafe()).toBeUndefined();
        expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
        yield* Fiber.interrupt(kept);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a revoke written by another process ends the open socket within a minute", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const phone = yield* pairPhone();
      const socket = yield* store.holdDeviceSession(phone.sessionId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* sql`
        UPDATE auth_sessions SET revoked_at = '1970-01-01T00:00:01.000Z'
        WHERE session_id = ${phone.sessionId}
      `;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(socket);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a session check reports the renewed expiry", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(2));
      const session = yield* store.verify(phone.token);
      // 180 days from this use on day two, instead of 30 from pairing.
      expect(session.expiresAt!.epochMilliseconds - phone.expiresAt.epochMilliseconds).toBe(
        days(152),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a ticket issued before a revoke, or a deleted session, is refused", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const connect = (ticket: string) =>
        store.verifyWebSocketToken(ticket).pipe(
          Effect.as("connected"),
          Effect.catch((error) => Effect.succeed(error._tag)),
        );
      const revoked = yield* pairPhone();
      const deleted = yield* pairPhone();
      const revokedTicket = yield* store.issueWebSocketToken(revoked.sessionId);
      const deletedTicket = yield* store.issueWebSocketToken(deleted.sessionId);
      expect(yield* connect(revokedTicket.token)).toBe("connected");
      yield* store.revoke(revoked.sessionId);
      yield* sql`DELETE FROM auth_sessions WHERE session_id = ${deleted.sessionId}`;
      expect(yield* connect(revokedTicket.token)).toBe("WebSocketSessionRevokedError");
      expect(yield* connect(deletedTicket.token)).toBe("UnknownWebSocketSessionError");
      expect(yield* outcome(deleted.token)).toBe("UnknownSessionTokenError");
      yield* store.holdDeviceSession(deleted.sessionId);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("while reads fail, new connections are refused and an open socket stays up", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const phone = yield* pairPhone();
      const socket = yield* store.holdDeviceSession(phone.sessionId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* sql`ALTER TABLE auth_sessions RENAME TO auth_sessions_away`;
      expect(yield* outcome(phone.token)).toBe("SessionCredentialVerificationError");
      // This one starts while reads already fail.
      const late = yield* store.holdDeviceSession(phone.sessionId).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.minutes(3));
      expect(socket.pollUnsafe()).toBeUndefined();
      expect(late.pollUnsafe()).toBeUndefined();

      yield* sql`ALTER TABLE auth_sessions_away RENAME TO auth_sessions`;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* store.revoke(phone.sessionId);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(socket);
      yield* Fiber.join(late);
    }).pipe(Effect.provide(layer)),
  );

  const fixed: ReadonlyArray<readonly [string, IssueInput]> = [
    ["a machine link", { subject: "agent-machine:env-macbook" }],
    ["an untagged machine link", { subject: "agent-machine-link" }],
    ["a command line token", { subject: "cli-issued-session" }],
    ["a bot", { client: { deviceType: "bot" } }],
    ["the desktop app's local token", { subject: "desktop-bootstrap" }],
    ["a narrow token", { scopes: ["orchestration:read", "orchestration:operate"] }],
    ["a proof-bound token", { method: "dpop-access-token", proofKeyThumbprint: "key" }],
  ];
  it.effect.each(fixed)("%s keeps its fixed expiry and its open socket", ([, input]) =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const session = yield* pairPhone(input);
      const socket = yield* store.holdDeviceSession(session.sessionId).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.days(29));
      expect(yield* outcome(session.token)).toEqual(session.scopes);
      expect(yield* storedLifetime(session.sessionId)).toBe(days(30));
      yield* TestClock.adjust(Duration.days(1));
      expect(yield* outcome(session.token)).toBe("SessionTokenExpiredError");
      yield* store.revoke(session.sessionId);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(socket.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(socket);
    }).pipe(Effect.provide(layer)),
  );
});
