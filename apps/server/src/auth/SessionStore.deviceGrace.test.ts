import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes, EnvironmentId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import {
  computeRetentionCutoffIso,
  computeSessionExpiryCutoffIso,
} from "../persistence/DatabaseRetentionPolicy.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

type Repository = AuthSessions.AuthSessionRepository["Service"];

/** The real store. `extend` can step in just before the write that brings a device back. */
const layer = (
  extend: (repository: Repository) => Repository["extendExpiry"] = (repository) =>
    repository.extendExpiry,
) =>
  Layer.effect(SessionStore.SessionStore, SessionStore.make).pipe(
    Layer.provide(
      Layer.effect(
        AuthSessions.AuthSessionRepository,
        Effect.map(AuthSessions.make, (repository) => ({
          ...repository,
          extendExpiry: extend(repository),
        })),
      ),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("issuer")),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cp-device-grace-test-" })),
  );

type IssueInput = NonNullable<Parameters<SessionStore.SessionStore["Service"]["issue"]>[0]>;

/** A phone paired with a fixed 30 days and not used after that, as 0.0.146 left it. */
const pairPhone = (overrides?: IssueInput) =>
  Effect.flatMap(SessionStore.SessionStore, (store) =>
    store.issue({
      subject: "one-time-token",
      method: "bearer-access-token",
      scopes: AuthStandardClientScopes,
      client: { label: "iPhone", deviceType: "mobile" },
      ...overrides,
    }),
  );

const outcome = (token: string) =>
  Effect.flatMap(SessionStore.SessionStore, (store) =>
    store.verify(token).pipe(
      Effect.map((session) => session.scopes),
      Effect.catch((error) => Effect.succeed(error._tag)),
    ),
  );

const listed = Effect.flatMap(SessionStore.SessionStore, (store) => store.listActive()).pipe(
  Effect.map((sessions) => sessions.map((session) => session.sessionId)),
);

const GRACE_MS = Duration.toMillis(Duration.days(5));

it.layer(NodeServices.layer)("SessionStore device grace", (it) => {
  it.effect("an expired phone comes back by itself for 5 days, then stays signed in", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.millis(Duration.toMillis(Duration.days(30)) + GRACE_MS - 1));
      const session = yield* store.verify(phone.token);
      const now = yield* DateTime.now;
      expect(session.scopes).toEqual(AuthStandardClientScopes);
      expect(session.expiresAt!.epochMilliseconds - now.epochMilliseconds).toBe(
        Duration.toMillis(Duration.days(180)),
      );
      // The same steps a phone takes next: a ticket, then the socket.
      const ticket = yield* store.issueWebSocketToken(phone.sessionId);
      expect((yield* store.verifyWebSocketToken(ticket.token)).sessionId).toBe(phone.sessionId);
      yield* TestClock.adjust(Duration.days(170));
      expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("at the limit it is refused, and earlier attempts elsewhere did not move it", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.millis(Duration.toMillis(Duration.days(30)) + GRACE_MS));
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
      expect(yield* listed).not.toContain(phone.sessionId);
      yield* TestClock.adjust(Duration.days(1));
      expect(yield* outcome(phone.token)).toBe("SessionTokenExpiredError");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("an expired phone is listed and can be revoked, which ends it for good", () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.SessionStore;
      const phone = yield* pairPhone();
      const other = yield* pairPhone();
      const revokedEarlier = yield* pairPhone();
      yield* store.revoke(revokedEarlier.sessionId);
      yield* TestClock.adjust(Duration.days(32));
      expect((yield* listed).toSorted()).toEqual([phone.sessionId, other.sessionId].toSorted());
      expect(yield* outcome(revokedEarlier.token)).toBe("SessionTokenRevokedError");

      expect(yield* store.revoke(phone.sessionId)).toBe(true);
      expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
      const current = yield* pairPhone();
      expect(yield* store.revokeAllExcept(current.sessionId)).toBe(1);
      expect(yield* outcome(other.token)).toBe("SessionTokenRevokedError");
      expect(yield* listed).toEqual([current.sessionId]);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("a revoke that lands while the phone is coming back wins", () =>
    Effect.gen(function* () {
      const phone = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(32));
      expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
      expect(yield* outcome(phone.token)).toBe("SessionTokenRevokedError");
    }).pipe(
      Effect.provide(
        layer(
          (repository) => (input) =>
            repository
              .revoke({ sessionId: input.sessionId, revokedAt: input.ifExpiresAfter })
              .pipe(Effect.andThen(repository.extendExpiry(input))),
        ),
      ),
    ),
  );

  it.effect("a failed write lets nobody in and is not reported as an ended sign-in", () =>
    Effect.gen(function* () {
      const failing = yield* Ref.make(true);
      yield* Effect.gen(function* () {
        const phone = yield* pairPhone();
        yield* TestClock.adjust(Duration.days(32));
        expect(yield* outcome(phone.token)).toBe("SessionCredentialVerificationError");
        yield* Ref.set(failing, false);
        expect(yield* outcome(phone.token)).toEqual(AuthStandardClientScopes);
      }).pipe(
        Effect.provide(
          layer(
            (repository) => (input) =>
              Effect.flatMap(Ref.get(failing), (fail) =>
                fail
                  ? Effect.fail(new PersistenceSqlError({ operation: "test", detail: "busy" }))
                  : repository.extendExpiry(input),
              ),
          ),
        ),
      );
    }),
  );

  it.effect("many requests at once all get in, with one write applied", () =>
    Effect.gen(function* () {
      const applied = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const phone = yield* pairPhone();
        yield* TestClock.adjust(Duration.days(32));
        const results = yield* Effect.all(
          Array.from({ length: 10 }, () => outcome(phone.token)),
          { concurrency: "unbounded" },
        );
        expect(results).toEqual(Array.from({ length: 10 }, () => AuthStandardClientScopes));
        expect(yield* Ref.get(applied)).toBe(1);
      }).pipe(
        Effect.provide(
          layer(
            (repository) => (input) =>
              repository
                .extendExpiry(input)
                .pipe(
                  Effect.tap((done) => (done ? Ref.update(applied, (n) => n + 1) : Effect.void)),
                ),
          ),
        ),
      );
    }),
  );

  it.effect("a token whose row is gone, or whose signature is wrong, never comes back", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const gone = yield* pairPhone();
      const kept = yield* pairPhone();
      yield* TestClock.adjust(Duration.days(32));
      yield* sql`DELETE FROM auth_sessions WHERE session_id = ${gone.sessionId}`;
      expect(yield* outcome(gone.token)).not.toEqual(AuthStandardClientScopes);
      const [payload] = kept.token.split(".");
      const [, otherSignature] = gone.token.split(".");
      expect(yield* outcome(`${payload}.${otherSignature}`)).toBe(
        "InvalidSessionTokenSignatureError",
      );
    }).pipe(Effect.provide(layer())),
  );

  const excluded: ReadonlyArray<readonly [string, IssueInput]> = [
    ["a machine link", { subject: "agent-machine:env-macbook" }],
    ["an untagged machine link", { subject: "agent-machine-link" }],
    ["a command line token", { subject: "cli-issued-session" }],
    ["a bot", { client: { deviceType: "bot" } }],
    ["the desktop app's local token", { subject: "desktop-bootstrap" }],
    ["a narrow token", { scopes: ["orchestration:read", "orchestration:operate"] }],
    ["a browser's cookie", { method: "browser-session-cookie" }],
    ["a proof-bound token", { method: "dpop-access-token", proofKeyThumbprint: "key" }],
  ];
  it.effect.each(excluded)("%s gets no grace", ([, input]) =>
    Effect.gen(function* () {
      const session = yield* pairPhone(input);
      yield* TestClock.adjust(Duration.days(30));
      expect(yield* outcome(session.token)).toBe("SessionTokenExpiredError");
      expect(yield* listed).not.toContain(session.sessionId);
    }).pipe(Effect.provide(layer())),
  );

  it("cleanup keeps an expired row for the whole grace, however short retention is", () => {
    const now = DateTime.makeUnsafe("2026-12-29T00:00:00.000Z");
    for (const retentionDays of [1, 5]) {
      expect(computeSessionExpiryCutoffIso(retentionDays, now)).toBe("2026-12-24T00:00:00.000Z");
    }
    expect(computeSessionExpiryCutoffIso(30, now)).toBe(computeRetentionCutoffIso(30, now));
  });
});
