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
