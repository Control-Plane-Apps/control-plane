import { it as effectIt } from "@effect/vitest";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect, it, vi } from "vite-plus/test";
import { acquireProjectWriter } from "./reach/projectMoveFence.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import {
  admit,
  checkpoints,
  commands,
  drainEnabled,
  persistedIdle,
  linkedQueueIdle,
  published,
  ServiceDrain,
  registerDrain,
  installDrain,
  serviceDrain,
} from "./serviceDrain.ts";

const idle = async () => true;
it("enables the service drain only for the explicit desktop opt-in", () => {
  expect(drainEnabled({ mode: "desktop" })).toBe(false);
  expect(drainEnabled({ mode: "desktop", independentService: false })).toBe(false);
  expect(drainEnabled({ mode: "web", independentService: true })).toBe(false);
  expect(drainEnabled({ mode: "desktop", independentService: true })).toBe(true);
});

it("blocks staggered turns and a write completed inside a concurrent idle probe", async () => {
  const probe = Promise.withResolvers<boolean>();
  const gate = new ServiceDrain(() => probe.promise);
  const first = gate.enter()!;
  const second = gate.enter()!;
  first();
  expect(await gate.drain()).toBe("blocked");
  second();
  const request = gate.drain();
  expect(await gate.drain()).toBe("blocked");
  gate.enter()!();
  probe.resolve(true);
  expect(await request).toBe("blocked");
  expect(await gate.drain()).toBe("drained");
  expect(gate.enter()).toBeUndefined();
});

it("refuses failed checks, cancels a pending probe on resume and tolerates replay", async () => {
  const probe = vi
    .fn(idle)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(false);
  const gate = new ServiceDrain(probe);
  expect(await gate.drain()).toBe("blocked");
  expect(await gate.drain()).toBe("blocked");
  const pending = gate.drain();
  await gate.resume();
  expect(await pending).toBe("blocked");
  expect(await gate.drain()).toBe("drained");
  expect(await gate.drain()).toBe("drained");
  expect(gate.enter()).toBeUndefined();
  await gate.resume();
  await gate.resume();
  expect(gate.enter()).toBeDefined();
});

effectIt.effect(
  "tracks both pubsub consumers and refuses already constructed work after the freeze",
  () =>
    Effect.gen(function* () {
      const close = registerDrain(idle);
      try {
        const gate = serviceDrain()!;
        const event = { type: "thread.turn-start-requested" };
        published(event);
        commands.received(event);
        expect(yield* Effect.promise(() => gate.drain())).toBe("blocked");
        checkpoints.received(event);
        const write = admit(Effect.succeed(true), () => ({
          _tag: "Paused" as const,
          message: "paused",
        }));
        expect(yield* Effect.promise(() => gate.drain())).toBe("drained");
        expect((yield* Effect.flip(write)).message).toBe("paused");
        const observed = vi.fn();
        const waiting = yield* Effect.forkChild(gate.observe(Effect.sync(observed)));
        yield* Effect.yieldNow;
        expect(observed).not.toHaveBeenCalled();
        yield* Effect.promise(() => gate.resume());
        yield* Fiber.join(waiting);
        expect(observed).toHaveBeenCalledOnce();
        expect(yield* write).toBe(true);
      } finally {
        close();
      }
    }),
);

effectIt.effect("service drain exposes control callbacks only for the server scope", () =>
  Effect.gen(function* () {
    const read = serviceDrain;
    expect(read()).toBeUndefined();
    const stale = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installDrain(Effect.succeed(true));
        const callbacks = read()!;
        expect(yield* Effect.promise(() => callbacks.drain())).toBe("drained");
        expect(serviceDrain()!.enter()).toBeUndefined();
        yield* Effect.promise(() => callbacks.resume());
        expect(serviceDrain()!.enter()).toBeDefined();
        return callbacks;
      }),
    );
    expect(read()).toBeUndefined();
    expect(serviceDrain()).toBeUndefined();
    expect(yield* Effect.promise(() => stale.drain())).toBe("blocked");
  }),
);

effectIt.effect(
  "checks migrated SQLite for pending turns, running turns and independent writers",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* persistedIdle(sql)).toBe(true);
      yield* sql`INSERT INTO projection_turns (thread_id, pending_message_id, state,requested_at,checkpoint_files_json)
      VALUES ('synthetic','m','pending','2026-01-01T00:00:00Z','[]')`;
      expect(yield* persistedIdle(sql)).toBe(false);
      yield* sql`UPDATE projection_turns SET turn_id='t', state='running'`;
      expect(yield* persistedIdle(sql)).toBe(false);
      yield* sql`UPDATE projection_turns SET state='completed'`;
      expect(yield* persistedIdle(sql)).toBe(true);
      const close = registerDrain(idle);
      try {
        const gate = serviceDrain()!;
        const request = acquireProjectWriter(sql, "p", "provider");
        yield* Effect.promise(() => gate.drain());
        expect((yield* Effect.flip(request)).message).toMatch(/draining/);
        expect(yield* persistedIdle(sql)).toBe(true);
      } finally {
        close();
      }
      yield* sql`INSERT INTO project_move_writers (project_id,operation_id,owner_pid,owner_host,owner_generation,kind)
      VALUES ('p','op',1,'test','test','provider')`;
      expect(yield* persistedIdle(sql)).toBe(false);
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it("leaves pending linked receipts and queued sends with their existing owner", async () => {
  const request = Object.freeze({ messageId: "request", replyTo: "manager" });
  const queued = Object.freeze([{ messageId: "follow-up", replyTo: "manager" }]);
  const record = Object.freeze({
    threadId: "manager",
    state: "open",
    inFlight: request,
    queuedSends: queued,
    resultReceipts: Object.freeze(["previous"]),
  });
  const gate = new ServiceDrain(async () => linkedQueueIdle([record]));
  expect(await gate.drain()).toBe("blocked");
  await gate.resume();
  expect(await gate.drain()).toBe("blocked");
  expect(linkedQueueIdle([{ ...record, queuedSends: [] }])).toBe(false);
  expect(linkedQueueIdle([{ ...record, inFlight: null }])).toBe(false);
  expect(linkedQueueIdle([{ ...record, inFlight: null, queuedSends: [] }])).toBe(true);
  expect(record.inFlight).toBe(request);
  expect(record.queuedSends).toBe(queued);
  expect(record.resultReceipts).toEqual(["previous"]);
});

it("does not wait for a worker result that no manager has started", () => {
  const result = { messageId: "cp-remote-send:manager:result:one" };
  const idle = (send: { messageId: string; baselineTurnId?: string | null }) =>
    linkedQueueIdle([{ threadId: "manager", state: "open", inFlight: null, queuedSends: [send] }]);
  expect(idle(result)).toBe(true);
  // It may have reached the manager already, so the bridge must settle it first.
  expect(idle({ ...result, baselineTurnId: null })).toBe(false);
  // A closed manager can wait for its machine for as long as that takes.
  for (const state of ["settled", "lost"])
    expect(
      linkedQueueIdle([
        {
          threadId: "manager",
          state,
          inFlight: null,
          queuedSends: [{ ...result, baselineTurnId: null }],
        },
      ]),
    ).toBe(true);
  expect(idle({ messageId: "cp-remote-send:manager:request" })).toBe(false);
  expect(idle({ messageId: "cp-remote-send:other:result:one" })).toBe(false);
});
