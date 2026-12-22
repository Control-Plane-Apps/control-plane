import { statusModelDisabledReason } from "@cp/contracts";
import type { ModelSelection, ProjectId, ServerProvider, ServerSettings } from "@cp/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Clock from "effect/Clock";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import type { StatusInput, StatusProvider } from "./TextGeneration.ts";

export function statusSelection(
  settings: Pick<ServerSettings, "statusModelSelection" | "textGenerationModelSelection">,
  providers: readonly ServerProvider[],
): ModelSelection | undefined {
  const available = providers.filter(
    (p) =>
      p.enabled &&
      p.installed &&
      p.supportsTextGeneration !== false &&
      p.availability !== "unavailable" &&
      p.status !== "disabled" &&
      p.status !== "error" &&
      p.auth.status !== "unauthenticated",
  );
  const chosen = settings.statusModelSelection;
  if (chosen) return available.some((p) => p.instanceId === chosen.instanceId) ? chosen : undefined;
  const title = settings.textGenerationModelSelection;
  // Resolve the account before availability. A temporarily offline account must
  // never redirect project data to another instance.
  const instances = providers.filter((p) => p.driver === "codex");
  const codex =
    instances.find((p) => p.instanceId === title.instanceId) ??
    instances.find((p) => p.instanceId === "codex" && p.enabled) ??
    (instances.filter((p) => p.enabled).length === 1
      ? instances.find((p) => p.enabled)
      : undefined);
  if (!codex || !available.includes(codex)) return;
  const luna = codex.models
    .filter((m) => !m.isCustom && !m.isLegacy && /^gpt-\d+(?:\.\d+)*-luna$/.test(m.slug))
    .sort((a, b) => b.slug.localeCompare(a.slug, "en", { numeric: true }))[0];
  if (luna) return { instanceId: codex.instanceId, model: luna.slug };
}

const idleMs = 300_000;
type Session = Effect.Success<ReturnType<StatusProvider["open"]>>;
type Pool = {
  scope: Scope.Closeable;
  connection: Effect.Effect<StatusProvider, unknown>;
  identity: ProviderInstance | string;
  account: string;
  refs: number;
};
type Entry = {
  pool: Pool;
  instance: ProviderInstance;
  key: string;
  owner: string;
  session: Session;
  count: number;
  used: number;
};

export const makeStatusSessions = Effect.gen(function* () {
  const pools = new Map<ProviderInstance | string, Pool>();
  const sessions = new Map<ProjectId, Entry>();
  const pending = new Map<ProjectId, { key: string; owner: string }>();
  const release = Effect.fnUntraced(function* (pool: Pool) {
    if (--pool.refs === 0) {
      if (pools.get(pool.identity) === pool) pools.delete(pool.identity);
      yield* Scope.close(pool.scope, Exit.void);
    }
  });
  const forget = Effect.fnUntraced(function* (id: ProjectId) {
    pending.delete(id);
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    yield* entry.session.close.pipe(Effect.timeout("2 seconds"), Effect.ignoreCause);
    yield* release(entry.pool);
  });
  const reset = Effect.suspend(() => {
    pending.clear();
    pools.clear();
    return Effect.forEach([...sessions.keys()], forget, { discard: true });
  });
  yield* Effect.addFinalizer(() => reset);
  const expire = Effect.fnUntraced(function* (at?: number) {
    const now = at ?? (yield* Clock.currentTimeMillis);
    for (const [id, entry] of sessions) if (now - entry.used >= idleMs) yield* forget(id);
  });
  const generate = Effect.fnUntraced(function* (
    id: ProjectId,
    instance: ProviderInstance,
    key: string,
    input: StatusInput,
    account = key,
    owner = "",
    stillCurrent: Effect.Effect<boolean> = Effect.succeed(true),
  ) {
    if (statusModelDisabledReason(instance.driverKind))
      return yield* Effect.fail("No isolated status provider");
    const open = instance.textGeneration.openStatusProvider;
    if (!open) return yield* Effect.fail("No isolated status provider");
    const now = yield* Clock.currentTimeMillis;
    const config = instance.textGeneration.statusPoolKey;
    const identity = config === undefined ? instance : JSON.stringify([config, account]);
    let entry = sessions.get(id);
    if (
      entry &&
      (entry.instance !== instance ||
        entry.owner !== owner ||
        entry.key !== key ||
        entry.pool.identity !== identity ||
        entry.pool.account !== account ||
        now - entry.used >= idleMs)
    ) {
      yield* forget(id);
      entry = undefined;
    }
    if (!entry) {
      const request = { key, owner };
      pending.set(id, request);
      let pool = pools.get(identity);
      if (!pool || pool.account !== account) {
        const scope = Scope.makeUnsafe();
        const connection = yield* Effect.cached(open.pipe(Scope.provide(scope)));
        // A second project may have installed the pool while building the lazy effect.
        const shared = pools.get(identity);
        pool =
          shared && shared.account === account
            ? shared
            : { scope, connection, refs: 0, identity, account };
        pools.set(identity, pool);
      }
      pool.refs++;
      const acquired = pool;
      const session = yield* pool.connection.pipe(
        // Do not expose board contents while opening a provider session.
        Effect.flatMap((p) => p.open({ ...input, prompt: "" })),
        Scope.provide(pool.scope),
        Effect.onError(() => {
          if (pending.get(id) === request) pending.delete(id);
          return release(acquired);
        }),
      );
      if (pending.get(id) !== request) {
        yield* session.close.pipe(Effect.timeout("2 seconds"), Effect.ignoreCause);
        yield* release(acquired);
        return yield* Effect.fail("Status provider changed during acquisition");
      }
      pending.delete(id);
      entry = { pool, instance, key, owner, session, count: 0, used: now };
      sessions.set(id, entry);
    }
    if (
      !(yield* stillCurrent) ||
      sessions.get(id) !== entry ||
      pools.get(identity) !== entry.pool
    ) {
      if (sessions.get(id) === entry) yield* forget(id);
      return yield* Effect.fail("Status provider changed before generation");
    }
    entry.used = now;
    const text = yield* entry.session.generate(input.prompt).pipe(Effect.onError(() => forget(id)));
    entry.used = yield* Clock.currentTimeMillis;
    if (++entry.count >= 32) yield* forget(id);
    return text;
  });
  const invalidate = (id: ProjectId, key: string) =>
    (sessions.get(id) ?? pending.get(id))?.key !== key ? forget(id) : Effect.void;
  return {
    generate,
    forget,
    reset,
    expire,
    invalidate,
    owner: (id: ProjectId) => (sessions.get(id) ?? pending.get(id))?.owner,
    projects: () => [...sessions.keys(), ...pending.keys()],
  };
});
