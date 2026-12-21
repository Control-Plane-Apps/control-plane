import { assert, it } from "@effect/vitest";
import { makeLinuxMargin } from "./linuxCapacity.ts";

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
