import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
  makeCapacityPublications,
  CapacityPublications,
  capacityWake,
  makeAdmissionRefill,
} from "./admissionRefill.ts";

it.effect("does not lose a release between a refused attempt and parking", () =>
  Effect.gen(function* () {
    const refill = yield* makeAdmissionRefill;
    let calls = 0;
    const attempt = Effect.gen(function* () {
      if (++calls === 1) {
        yield* refill.notify;
        return yield* Effect.fail("busy");
      }
      return "accepted";
    });
    expect(yield* refill.retry(attempt, (e) => e === "busy")).toBe("accepted");
    expect(calls).toBe(2);
  }),
);

it.effect("cancellation removes a waiter even when another Project refills", () =>
  Effect.gen(function* () {
    const refill = yield* makeAdmissionRefill;
    const attempted = yield* Deferred.make<void>();
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls++;
      yield* Deferred.succeed(attempted, undefined);
      return yield* Effect.fail("busy");
    });
    const fiber = yield* refill.retry(attempt, () => true).pipe(Effect.forkChild);
    yield* Deferred.await(attempted);
    yield* Fiber.interrupt(fiber);
    yield* refill.notify;
    yield* TestClock.adjust("2 seconds");
    expect(calls).toBe(1);
  }),
);

it.effect("rechecks external capacity and propagates a lost authorization", () =>
  Effect.gen(function* () {
    const refill = yield* makeAdmissionRefill;
    let calls = 0;
    const attempt = Effect.suspend(() => Effect.fail(++calls === 1 ? "busy" : "unauthorized"));
    const fiber = yield* refill
      .retry(attempt, (e) => e === "busy")
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(fiber)).toBe("unauthorized");
    expect(calls).toBe(2);
  }),
);

it.effect("only a publication wakes stale discovery, then a drain ends the retry", () =>
  Effect.gen(function* () {
    const publications = yield* makeCapacityPublications;
    const refill = yield* makeAdmissionRefill.pipe(
      Effect.provideService(CapacityPublications, publications),
    );
    const attempted = yield* Deferred.make<void>();
    let calls = 0;
    const attempt = Effect.gen(function* () {
      calls++;
      yield* Deferred.succeed(attempted, undefined);
      return yield* Effect.fail(
        calls === 1 ? "stale capacity decision" : "capacity controller: drain",
      );
    });
    const waiting = yield* refill
      .retry(attempt, (error) => capacityWake(error) ?? false)
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(attempted);
    yield* refill.notify;
    yield* Effect.yieldNow;
    expect(calls).toBe(1);
    yield* publications.published;
    expect(yield* Fiber.join(waiting)).toBe("capacity controller: drain");
    expect(calls).toBe(2);
  }),
);

it.effect(
  "matches linked priority, cancellation and expiry on home, project and request together",
  () =>
    Effect.gen(function* () {
      const queue = (yield* makeAdmissionRefill).drain;
      if (!queue) return yield* Effect.die("Missing drain queue");
      const demand = { bytes: 3, millicores: 3 };
      const sample = { available: demand, accounted: {} };
      const a = queue.linked("a", "project", "same", 0);
      const b = queue.linked("b", "project", "same", 0);
      const other = queue.linked("a", "other", "same", 0);
      for (const ticket of [a, b, other])
        queue.check(
          ticket,
          undefined,
          demand,
          sample,
          [],
          "insufficient memory after pending demand",
        );
      const admission = (home?: string, project = "project") =>
        queue.check(undefined, "same", demand, sample, [], undefined, project, home);
      expect(admission()).toBeDefined();
      expect(admission("b")).toBeDefined();
      expect(admission("a", "other")).toBeDefined();
      expect(admission("a")).toBeUndefined();
      queue.expire(1, [{ request_id: "same" }, { request_id: "same", project_id: "project" }]);
      expect([a, b, other].map(queue.has)).toEqual([true, true, true]);
      queue.expire(2, [{ request_id: "same", home_id: "a", project_id: "project" }]);
      expect([a, b, other].map(queue.has)).toEqual([false, true, true]);
      expect(admission("a")).toBeDefined();
      expect(admission("b")).toBeUndefined();
      queue.forget(b);
      expect(queue.has(other)).toBe(true);
      expect(admission("a", "other")).toBeUndefined();
      queue.expire(36000);
      expect(queue.has(other)).toBe(false);
    }),
);
