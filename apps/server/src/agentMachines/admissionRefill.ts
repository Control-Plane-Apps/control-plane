import { makeCapacityWaits } from "./capacityWaits.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export const MEMORY_SHORTAGE = "insufficient memory after pending demand";
export const CPU_SHORTAGE = "insufficient CPU after pending demand";
export const isCapacityShortage = (reason: string | null) =>
  reason === MEMORY_SHORTAGE || reason === CPU_SHORTAGE;

// The owner publishes unsafe on pressure and that decision can expire before
// its replacement arrives. Local releases cannot refresh either observation.
export const needsPublication = (reason: string | null) =>
  reason === "capacity controller: unsafe" || reason === "stale capacity decision";

export function capacityWake(reason: string | null): true | "publication" | undefined {
  if (isCapacityShortage(reason)) return true;
  if (needsPublication(reason)) return "publication";
  return undefined;
}

// A signal is a reason to re-evaluate, never a reservation. Capture it before
// the attempt so a release between refusal and parking cannot be missed.
export const makeCapacityPublications = Effect.gen(function* () {
  let changed = yield* Deferred.make<void>();
  let publication = yield* Deferred.make<void>();
  const listeners = new Set<Effect.Effect<void>>();
  const subscribe = (wake: Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        listeners.add(wake);
      }),
      () =>
        Effect.sync(() => {
          listeners.delete(wake);
        }),
    );
  const notify = Effect.gen(function* () {
    const next = yield* Deferred.make<void>();
    const previous = changed;
    changed = next;
    yield* Deferred.succeed(previous, undefined);
    // Listeners only enqueue a pass. Never run discovery on the dispatch fiber.
    yield* Effect.forEach([...listeners], (wake) => wake, { discard: true });
  });
  const published = Effect.gen(function* () {
    const next = yield* Deferred.make<void>();
    const previous = publication;
    publication = next;
    yield* Deferred.succeed(previous, undefined);
    yield* notify;
  });
  return { published, notify, subscribe, capture: () => ({ changed, publication }) };
});

export const CapacityPublications = Context.Reference<
  Effect.Success<typeof makeCapacityPublications> | undefined
>("t3/agentMachines/CapacityPublications", { defaultValue: () => undefined });

type Demand = { readonly bytes: number; readonly millicores: number };
type Claim = {
  readonly thread_id: string;
  readonly request_id: string;
  readonly peak_bytes: number;
  readonly peak_millicores: number;
};
export const CapacityMeasurement = Context.Reference<{ value?: string } | undefined>(
  "t3/agentMachines/CapacityMeasurement",
  { defaultValue: () => undefined },
);
export const isReportedWait = (reason: string) =>
  isCapacityShortage(reason) ||
  needsPublication(reason) ||
  [
    "capacity controller: hold",
    "capacity controller: drain",
    "capacity controller unavailable",
  ].includes(reason);
export type LinkedClaim = {
  readonly homeId: string;
  readonly projectId: string;
  readonly requestId: string;
};
const linkedKey = ({ homeId, projectId, requestId }: LinkedClaim) =>
  JSON.stringify([homeId, projectId, requestId]);
type Ticket = {
  readonly requestId?: string;
  readonly linked?: { key: string; expiresAt: number };
};
export const RefillTicket = Context.Reference<Ticket | undefined>("t3/agentMachines/RefillTicket", {
  defaultValue: () => undefined,
});

const claimId = (claim: Claim) => JSON.stringify([claim.thread_id, claim.request_id]);

// Only a live retry or a verified, bound phase can request a drain. This
// queue may withhold room, never grant it. The normal writer-side checks
// still own claims, receipts, resource credits, Stop and authority.
function makeDrainQueue() {
  const waiting = new Map<Ticket, { demand: Demand; incumbents: Set<string> }>();
  const phases = new Map<string, Ticket>();
  const peers = new Map<string, Ticket>();
  // A linked home polls every 15 seconds when idle with up to 20% jitter.
  // Missed renewals must not leave a drain behind after Stop or disconnection.
  const linked = (homeId: string, projectId: string, requestId: string, now: number): Ticket => {
    const key = linkedKey({ homeId, projectId, requestId });
    const ticket = peers.get(key);
    const expiresAt = now + 2 * 18_000;
    if (ticket?.linked && ticket.linked.expiresAt > now) {
      ticket.linked.expiresAt = expiresAt;
      return ticket;
    }
    if (ticket) waiting.delete(ticket);
    const fresh = { requestId, linked: { key, expiresAt } };
    peers.set(key, fresh);
    return fresh;
  };
  const phase = (requestId: string): Ticket => {
    const ticket = phases.get(requestId) ?? { requestId };
    phases.set(requestId, ticket);
    return ticket;
  };
  const forget = (ticket: Ticket) => {
    if (ticket.linked) {
      if (peers.get(ticket.linked.key) === ticket) peers.delete(ticket.linked.key);
    } else if (ticket.requestId) phases.delete(ticket.requestId);
    waiting.delete(ticket);
  };
  const retain = (pending: ReadonlySet<string>) => {
    for (const [id, ticket] of phases) if (!pending.has(id)) forget(ticket);
  };

  // Legacy rows contain only a request ID. It cannot identify which home
  // started work, so only an authenticated committed start retires a live wait.
  const expire = (
    now: number,
    claims: readonly { request_id: string; home_id?: string; project_id?: string }[] = [],
  ) => {
    if (!peers.size) return;
    for (const ticket of peers.values()) {
      if (ticket.linked && ticket.linked.expiresAt <= now) forget(ticket);
    }
    for (const claim of claims) {
      if (claim.home_id && claim.project_id)
        committed({
          homeId: claim.home_id,
          projectId: claim.project_id,
          requestId: claim.request_id,
        });
    }
  };
  const committed = (identity: LinkedClaim) => {
    const ticket = peers.get(linkedKey(identity));
    if (ticket) forget(ticket);
  };

  const check = (
    ticket: Ticket | undefined,
    requestId: string | undefined,
    demand: Demand,
    sample: {
      available: Demand;
      accounted: Readonly<Record<string, Demand & { requestId: string }>>;
    },
    claims: readonly Claim[],
    reason: string | undefined,
    projectId?: string,
    homeId?: string,
  ) => {
    if (reason !== undefined && !isCapacityShortage(reason)) return reason;
    let refusal = reason;
    if (!refusal && waiting.size) {
      // Model the room after work already running at refusal drains. New
      // work can fill the surplus but cannot replace those incumbents.
      let bytes = sample.available.bytes;
      let millicores = sample.available.millicores;
      for (const claim of claims) {
        const credit = sample.accounted[claim.thread_id];
        if (credit?.requestId !== claim.request_id) continue;
        bytes += Math.min(credit.bytes, claim.peak_bytes);
        millicores += Math.min(credit.millicores, claim.peak_millicores);
      }
      for (const [owner, head] of waiting) {
        if (
          (ticket === owner && (!owner.linked || !requestId)) ||
          (requestId &&
            requestId === owner.requestId &&
            (!owner.linked ||
              (homeId &&
                projectId &&
                owner.linked.key === linkedKey({ homeId, projectId, requestId }))))
        )
          break;
        if (head.demand.bytes > bytes || head.demand.millicores > millicores) continue;
        for (const claim of claims) {
          if (head.incumbents.has(claimId(claim))) continue;
          bytes -= claim.peak_bytes;
          millicores -= claim.peak_millicores;
        }
        if (bytes < demand.bytes + head.demand.bytes) refusal = MEMORY_SHORTAGE;
        else if (millicores < demand.millicores + head.demand.millicores) refusal = CPU_SHORTAGE;
        break;
      }
    }
    if (refusal && ticket && (!ticket.linked || peers.get(ticket.linked.key) === ticket)) {
      const entry = waiting.get(ticket);
      if (entry) entry.demand = demand;
      else waiting.set(ticket, { demand, incumbents: new Set(claims.map(claimId)) });
    }
    return refusal;
  };
  return {
    phase,
    linked,
    expire,
    committed,
    forget,
    retain,
    hasPhases: () => phases.size > 0,
    check,
    has: (ticket: Ticket) => waiting.has(ticket),
  };
}

export const makeAdmissionRefill = Effect.gen(function* () {
  const { notify, subscribe, capture } =
    (yield* CapacityPublications) ?? (yield* makeCapacityPublications);
  const drain = makeDrainQueue();
  const retry = <A, E, R>(
    attempt: Effect.Effect<A, E, R>,
    deferred: (error: E) => boolean | "publication",
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const ticket: Ticket = {};
      return Effect.gen(function* () {
        // Discovery without a verified local demand remains bounded. A live
        // local waiter owns its place until success, cancellation or refusal.
        const deadline = (yield* Clock.currentTimeNanos) + 6_000_000_000n;
        while (true) {
          const { changed, publication } = capture();
          const result = yield* attempt.pipe(
            Effect.provideService(RefillTicket, ticket),
            Effect.match({
              onFailure: (error) => ({ ok: false, error }) as const,
              onSuccess: (value) => ({ ok: true, value }) as const,
            }),
          );
          if (result.ok) return result.value;
          const wait = deferred(result.error);
          if (!wait) return yield* Effect.fail(result.error);
          // A linked host or external publisher cannot signal this process.
          // Only a live, interruptible caller waits for the next publication.
          const local = drain.has(ticket);
          const left = local ? 1_000_000_000n : deadline - (yield* Clock.currentTimeNanos);
          if (left <= 0n) return yield* Effect.fail(result.error);
          const delay = Math.min(1000, Math.ceil(Number(left) / 1e6));
          yield* Deferred.await(wait === "publication" ? publication : changed).pipe(
            Effect.timeoutOption(delay),
          );
          if (!local && (yield* Clock.currentTimeNanos) >= deadline)
            return yield* Effect.fail(result.error);
        }
      }).pipe(Effect.ensuring(Effect.sync(() => drain.forget(ticket))));
    });
  const signals: {
    subscribe?: typeof subscribe;
    drain?: typeof drain;
    waits?: ReturnType<typeof makeCapacityWaits>;
  } = { subscribe, drain, waits: makeCapacityWaits() };
  return { notify, retry, ...signals };
});
