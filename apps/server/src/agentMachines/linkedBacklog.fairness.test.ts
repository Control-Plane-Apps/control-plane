import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { makeLinkedBatch } from "./linkedBacklog.ts";
import { MEMORY_SHORTAGE } from "./admissionRefill.ts";
import type { PlacementInputs } from "./AgentMachines.ts";
const requirements = {
  dependsOn: [],
  capabilities: ["linux"] as const,
  nextPhase: { workload: "suite", bytes: 1000, millicores: 500 },
};
function offers(a: number | string, b: number): PlacementInputs {
  const candidate = (id: string, room: number | string) => ({
    id,
    label: id,
    ineligibleReason: typeof room === "string" ? room : null,
    capacity:
      typeof room === "string"
        ? null
        : {
            environmentId: id,
            machine: id,
            headroom: room,
            expiresAt: 5000,
            platform: "linux",
            architecture: "x64",
            execution: { worker: true, manager: true, standing: false },
          },
  });
  return {
    settings: {
      mode: "balanced",
      singleMachineId: null,
      localPreference: 50,
      allowLocalFallback: true,
      machines: {},
    },
    localOnly: false,
    candidates: [candidate("local", 8), candidate("a", a), candidate("b", b)],
    peerProjectIds: new Map([
      ["a", "projectA"],
      ["b", "projectB"],
    ]),
  };
}
it.effect(
  "ranks concurrent managers by remaining room even when later discovery finishes first",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10);
      const batch = yield* makeLinkedBatch(4);
      const plan = (i: number) => batch.select(i, offers(1.5, 1), ["a", "b"], requirements, false);
      const last = yield* plan(3).pipe(Effect.forkChild);
      const second = yield* plan(2).pipe(Effect.forkChild);
      yield* batch.finish(1);
      expect((yield* plan(0)).selected?.machineId).toBe("a");
      expect((yield* Fiber.join(second)).selected?.machineId).toBe("b");
      expect((yield* Fiber.join(last)).selected).toBeNull();
    }),
);
it.effect(
  "protects one eligible drain while keeping alternates useful and ignoring held hosts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10);
      const batch = yield* makeLinkedBatch(3);
      expect(
        (yield* batch.select(
          0,
          offers(MEMORY_SHORTAGE, 0),
          ["a"],
          requirements,
          true,
          offers(2, 4),
        )).waiting?.machineId,
      ).toBe("a");
      expect(
        (yield* batch.select(1, offers(2, 1), ["a", "b"], requirements, false)).selected?.machineId,
      ).toBe("b");
      expect(
        (yield* batch.select(
          2,
          offers("capacity controller: hold", 2),
          ["a"],
          requirements,
          true,
          offers(2, 2),
        )).waiting,
      ).toBeNull();
    }),
);

it.effect("books complementary peaks on separate axes and respects both limits", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10);
    const gib = 2 ** 30;
    const available = { bytes: 8 * gib, millicores: 8000 };
    const memory = { bytes: 6 * gib, millicores: 1000 };
    const cpu = { bytes: gib, millicores: 6000 };
    for (const [first, second, request] of [
      [memory, cpu, memory],
      [cpu, memory, cpu],
      [memory, cpu, { bytes: gib, millicores: 1000 }],
    ] as const) {
      const batch = yield* makeLinkedBatch(5);
      const plan = (index: number, peak: typeof memory, request = peak) => {
        const inputs = offers(
          Math.min(available.bytes / peak.bytes, available.millicores / peak.millicores),
          0,
        );
        const candidates = inputs.candidates.map((c) =>
          c.id === "a" && c.capacity
            ? { ...c, capacity: { ...c.capacity, resources: { available, peak } } }
            : c,
        );
        return batch.select(
          index,
          { ...inputs, candidates },
          ["a"],
          {
            ...requirements,
            nextPhase: { workload: "suite", ...request },
          },
          true,
        );
      };
      const small = { bytes: gib, millicores: 1000 };
      expect((yield* plan(0, first, request)).selected?.machineId).toBe("a");
      expect((yield* plan(1, second)).selected?.machineId).toBe("a");
      expect((yield* plan(2, { ...small, bytes: gib + 1 }, small)).selected).toBeNull();
      expect((yield* plan(3, { ...small, millicores: 1001 })).selected).toBeNull();
      expect((yield* plan(4, small)).selected?.machineId).toBe("a");
    }
  }),
);

it.effect("keeps mixed bookings conservative when peers send only scalar headroom", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10);
    const batch = yield* makeLinkedBatch(2);
    const plan = (index: number, bytes: number, millicores: number) =>
      batch.select(
        index,
        offers(8 / 6, 0),
        ["a"],
        {
          ...requirements,
          nextPhase: { workload: "suite", bytes, millicores },
        },
        true,
      );
    expect((yield* plan(0, 6 * 2 ** 30, 1000)).selected?.machineId).toBe("a");
    expect((yield* plan(1, 2 ** 30, 6000)).selected).toBeNull();
  }),
);
