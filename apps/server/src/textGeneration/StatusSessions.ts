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
  account: string;
  refs: number;
};
type Entry = {
  pool: Pool;
  instance: ProviderInstance;
  key: string;
  session: Session;
  count: number;
  used: number;
};

export const makeStatusSessions = Effect.gen(function* () {
  const pools = new Map<ProviderInstance, Pool>();
  const sessions = new Map<ProjectId, Entry>();
  const release = Effect.fnUntraced(function* (instance: ProviderInstance, pool: Pool) {
    if (--pool.refs === 0) {
      if (pools.get(instance) === pool) pools.delete(instance);
      yield* Scope.close(pool.scope, Exit.void);
    }
  });
  const forget = Effect.fnUntraced(function* (id: ProjectId) {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    yield* entry.session.close.pipe(Effect.timeout("2 seconds"), Effect.ignoreCause);
    yield* release(entry.instance, entry.pool);
  });
  const reset = Effect.suspend(() =>
    Effect.forEach([...sessions.keys()], forget, { discard: true }),
  );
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
  ) {
    // These ACP drivers can run provider-local tools without a client request.
    if (instance.driverKind === "grok" || instance.driverKind === "cursor")
      return yield* Effect.fail("No isolated status provider");
    const open = instance.textGeneration.openStatusProvider;
    if (!open) return yield* Effect.fail("No isolated status provider");
    const now = yield* Clock.currentTimeMillis;
    let entry = sessions.get(id);
    if (entry && (entry.instance !== instance || entry.key !== key || now - entry.used >= idleMs)) {
      yield* forget(id);
      entry = undefined;
    }
    if (!entry) {
      let pool = pools.get(instance);
      if (!pool || pool.account !== account) {
        const scope = Scope.makeUnsafe();
        pool = {
          scope,
          connection: yield* Effect.cached(open.pipe(Scope.provide(scope))),
          refs: 0,
          account,
        };
        pools.set(instance, pool);
      }
      pool.refs++;
      const acquired = pool;
      const session = yield* pool.connection.pipe(
        Effect.flatMap((p) => p.open(input)),
        Scope.provide(pool.scope),
        Effect.onError(() => release(instance, acquired)),
      );
      entry = { pool, instance, key, session, count: 0, used: now };
      sessions.set(id, entry);
    }
    entry.used = now;
    const text = yield* entry.session.generate(input.prompt).pipe(Effect.onError(() => forget(id)));
    entry.used = yield* Clock.currentTimeMillis;
    if (++entry.count >= 32) yield* forget(id);
    return text;
  });
  const invalidate = (id: ProjectId, key: string) =>
    sessions.get(id)?.key !== key ? forget(id) : Effect.void;
  return { generate, forget, reset, expire, invalidate, projects: () => [...sessions.keys()] };
});
