import { hostHeadroom } from "./hostHeadroom.ts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { CapacityPublications, makeCapacityPublications } from "./admissionRefill.ts";
import { macInputs, sampleCapacity } from "./backgroundCapacity.ts";

it.effect("refreshes without a reader and never serves an expired or replaced publication", () =>
  Effect.gen(function* () {
    let probes = 0;
    let generation = "first";
    const read = yield* sampleCapacity(
      Effect.map(Clock.currentTimeMillis, (sampledAt) => {
        probes++;
        return JSON.stringify({ sampledAt, expiresAt: sampledAt + 500, generation });
      }),
      Effect.sync(() => generation),
    );
    yield* TestClock.adjust(1);
    expect(yield* read).toContain("first");
    expect(yield* read).toContain("first");
    expect(probes).toBe(1);
    yield* TestClock.adjust(499);
    expect(yield* read).toBeUndefined();
    yield* TestClock.adjust(501);
    expect(yield* read).toContain("first");
    generation = "second";
    expect(yield* read).toBeUndefined();
    yield* TestClock.adjust(1000);
    expect(yield* read).toContain("second");
    expect(probes).toBe(3);
  }).pipe(Effect.scoped),
);

it.effect(
  "wakes once per fresh hold or drain, never for reads, races, failures or stale replays",
  () =>
    Effect.gen(function* () {
      const publications = yield* makeCapacityPublications;
      let wakes = 0;
      yield* publications.subscribe(
        Effect.sync(() => {
          wakes++;
        }),
      );
      let generation = 0;
      let probes = 0;
      const read = yield* sampleCapacity(
        Effect.gen(function* () {
          probes++;
          if (probes === 1) generation++;
          if (probes === 3) return yield* Effect.fail("probe unavailable");
          const sampledAt = probes === 4 ? 0 : yield* Clock.currentTimeMillis;
          return JSON.stringify({
            environmentId: "host",
            machine: "synthetic",
            boot: "boot",
            issuer: "controller",
            execution: { worker: true, manager: true, standing: true },
            generation: String(probes),
            state: probes === 2 ? "hold" : "drain",
            available: { bytes: 0, millicores: 0 },
            sampledAt,
            expiresAt: sampledAt + 6000,
          });
        }),
        Effect.sync(() => String(generation)),
        hostHeadroom(),
      ).pipe(Effect.provideService(CapacityPublications, publications));
      yield* TestClock.adjust(1);
      expect(yield* read).toBeUndefined();
      expect(wakes).toBe(0);
      yield* TestClock.adjust(1000);
      expect(wakes).toBe(1);
      expect(yield* read).toContain('"state":"hold"');
      expect(yield* read).toContain('"state":"hold"');
      expect(wakes).toBe(1);
      yield* TestClock.adjust(1000);
      expect(yield* read).toBeUndefined();
      expect(wakes).toBe(1);
      yield* TestClock.adjust(1000);
      expect(yield* read).toBeUndefined();
      expect(wakes).toBe(1);
      yield* TestClock.adjust(1000);
      expect(wakes).toBe(2);
      expect(yield* read).toContain('"state":"drain"');
      expect(wakes).toBe(2);
    }).pipe(Effect.scoped),
);

it("invalidates Mac samples for competing reservations, holds and legacy slots", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "capacity-"));
  const helper = NodePath.join(root, "helper");
  try {
    await NodeFSP.writeFile(helper, "");
    const before = await macInputs(root, helper);
    await NodeFSP.writeFile(NodePath.join(root, "peak-peer"), "1 2 3");
    expect(await macInputs(root, helper)).not.toEqual(before);
    await NodeFSP.writeFile(NodePath.join(root, "hold"), "");
    await expect(macInputs(root, helper)).rejects.toThrow("detailed inspection");
    await NodeFSP.rename(NodePath.join(root, "hold"), NodePath.join(root, "slot1"));
    await expect(macInputs(root, helper)).rejects.toThrow("detailed inspection");
  } finally {
    await NodeFSP.rm(root, { recursive: true });
  }
});

it("tracks bursts by axis, decays over the sample lifetime and resets on a new boot", () => {
  const observe = hostHeadroom();
  const read = (sampledAt: number, bytes: number, millicores: number, boot = "boot") =>
    JSON.parse(
      observe(
        JSON.stringify({
          boot,
          sampledAt,
          expiresAt: sampledAt + 4000,
          available: { bytes, millicores },
        }),
      ),
    ).burst;
  expect(read(0, 1000, 3000)).toEqual({ bytes: 0, millicores: 0 });
  expect(read(1000, 900, 2000)).toEqual({ bytes: 100, millicores: 1000 });
  expect(read(2000, 1000, 500)).toEqual({ bytes: 75, millicores: 1500 });
  expect(read(3000, 200, 100, "other")).toEqual({ bytes: 0, millicores: 0 });
});
