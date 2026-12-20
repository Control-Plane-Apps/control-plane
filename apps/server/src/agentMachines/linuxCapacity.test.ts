import { assert, it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { makeLinuxMargin, makeWorkloadHistory } from "./linuxCapacity.ts";
import { measureTurnGrowth, readPrivateMemory } from "./linuxGrowth.ts";

const GiB = 1024 ** 3;
it("adapts after distinct readings and restores the cold cushion on bursts, gaps or pressure", () => {
  const margin = makeLinuxMargin();
  const read = (at: number, free = 20, stressed = false) =>
    margin(at, free * GiB, 8 * GiB, stressed) / GiB;
  for (let i = 0; i < 20; i++) assert.equal(read(0), 8);
  for (let i = 1; i < 4; i++) assert.equal(read(i * 1000), 8);
  assert.equal(read(4000), 4);
  assert.equal(read(5000, 19), 6);
  assert.equal(read(4500, 2), 8);
  assert.equal(read(6000, 16), 8);
  assert.equal(read(13000), 8);
  for (let i = 1; i < 5; i++) read(13000 + i * 1000);
  assert.equal(read(18000), 4);
  assert.equal(read(19000, 20, true), 8);
  assert.equal(read(20000), 8);
});

it("ignores shared and resident pages and rejects a reused process ID", async () => {
  let start = 1;
  const read = async (path: string) =>
    path.endsWith("stat")
      ? "1 (abc) S " + "0 ".repeat(18) + start
      : "Private_Clean: 12 kB\nPrivate_Dirty: 34 kB\nShared_Dirty: 999 kB";
  assert.deepEqual(await readPrivateMemory(1, read), { start: "1", bytes: 46 * 1024 });
  await expect(
    readPrivateMemory(1, async (path) => {
      if (path.endsWith("rollup")) start++;
      return read(path);
    }),
  ).rejects.toThrow();
});

it.effect("learns peak growth for a workload without adding it to the declared demand", () =>
  Effect.gen(function* () {
    const history = makeWorkloadHistory();
    const request = { workload: "test", bytes: GiB, millicores: 1000 };
    assert.equal(history.estimate(), GiB / 2);
    const samples = [5, 7, 6];
    let active = true;
    const monitor = yield* measureTurnGrowth(
      1,
      "test",
      Effect.sync(() => active),
      async () => ({ start: "1", bytes: samples.shift()! * GiB }),
      history,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    active = false;
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(monitor);
    assert.equal(history.estimate(request), 2.5 * GiB);
    assert.equal(history.estimate({ ...request, bytes: 4 * GiB }), 4 * GiB);
    assert.equal(history.estimate({ ...request, workload: "other" }), GiB);
  }),
);
