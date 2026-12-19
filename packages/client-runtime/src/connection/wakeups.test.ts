import { describe, expect, it } from "@effect/vitest";

import {
  type ConnectionWakeup,
  isApplicationActiveWakeup,
  shouldResubscribeAfterWakeup,
} from "./wakeups.ts";

describe("connection wakeups", () => {
  it("classifies application-active wakeup variants", () => {
    const cases: ReadonlyArray<readonly [ConnectionWakeup, boolean]> = [
      ["application-active", true],
      ["application-active-probe", true],
      ["application-active-reconnect", true],
      ["network-path-changed", false],
      ["credentials-changed", false],
    ];

    for (const [reason, expected] of cases) {
      expect(isApplicationActiveWakeup(reason)).toBe(expected);
    }
  });

  it("resubscribes only on desktop application-active and skips mobile probe wakes", () => {
    const cases: ReadonlyArray<readonly [ConnectionWakeup, boolean]> = [
      ["application-active", true],
      ["application-active-probe", false],
      ["application-active-reconnect", false],
      ["network-path-changed", false],
      ["credentials-changed", false],
    ];

    for (const [reason, expected] of cases) {
      expect(shouldResubscribeAfterWakeup(reason)).toBe(expected);
    }
  });
});
