import { describe, expect, it } from "@effect/vitest";

import {
  MOBILE_BACKGROUND_RECONNECT_AFTER_MS,
  mobileApplicationActiveWakeup,
  trackMobilePath,
} from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it("uses a fast probe after a short interruption", () => {
    expect(mobileApplicationActiveWakeup(null, 20_000)).toBe("application-active-probe");
    // Switching apps for a couple of minutes keeps the session it already has.
    expect(mobileApplicationActiveWakeup(20_000, 20_000 + 2 * 60_000)).toBe(
      "application-active-probe",
    );
    expect(
      mobileApplicationActiveWakeup(20_000, 20_000 + MOBILE_BACKGROUND_RECONNECT_AFTER_MS - 1),
    ).toBe("application-active-probe");
  });

  it("replaces the session after a long background suspension", () => {
    expect(
      mobileApplicationActiveWakeup(20_000, 20_000 + MOBILE_BACKGROUND_RECONNECT_AFTER_MS),
    ).toBe("application-active-reconnect");
  });
});

it("probes an online handoff or interrupted route once, ignoring duplicate reports", () => {
  const changed = trackMobilePath();
  const wifi = { isConnected: true, type: "WIFI" };
  expect(changed({ isConnected: false })).toBe(false);
  expect(changed(wifi)).toBe(false);
  expect(changed(wifi)).toBe(false);
  expect(changed({ isConnected: true, type: "CELLULAR" })).toBe(true);
  expect(changed({ isConnected: false })).toBe(false);
  expect(changed({ isConnected: true, type: "CELLULAR" })).toBe(true);
  expect(changed({ isConnected: true, type: "CELLULAR" })).toBe(false);
});
