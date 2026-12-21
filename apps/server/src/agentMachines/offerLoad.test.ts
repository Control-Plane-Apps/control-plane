import { describe, expect, it } from "@effect/vitest";

import { cpuBusyFrom, parseIoSome60 } from "./offerLoad.ts";

describe("offer load readings", () => {
  it("reads the 60 second I/O some average, not the 10 second spike", () => {
    expect(
      parseIoSome60(
        "some avg10=95.00 avg60=12.50 avg300=3.00 total=1\nfull avg10=1.00 avg60=2.00 avg300=0.00 total=1\n",
      ),
    ).toBe(12.5);
    expect(parseIoSome60("")).toBeUndefined();
  });

  it("uses the 5 minute load per core", () => {
    expect(cpuBusyFrom([28, 7, 1], 28)).toBe(0.25);
    expect(cpuBusyFrom([1, Number.NaN, 1], 4)).toBeUndefined();
    expect(cpuBusyFrom([1, 1, 1], 0)).toBeUndefined();
  });
});
