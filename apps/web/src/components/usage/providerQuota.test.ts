import { expect, it } from "vite-plus/test";
import type { ClaudeAccount } from "@t3tools/contracts";
import { quotaLabel, quotaWindows } from "./providerQuota";

const account: ClaudeAccount = {
  id: "one",
  label: "One",
  configDir: "",
  signInState: "signedIn",
  usageLimits: {
    checkedAt: "2026-12-16T01:00:00Z",
    windows: [
      { id: "session", kind: "session", label: "5 hours", usedPercent: 10 },
      { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 },
    ],
  },
};
it("flags exhausted secondary windows before positive session availability", () => {
  expect(quotaLabel(account)).toBe("Weekly 0% left · 5 hours 90% left");
  expect(quotaLabel(account, true)).toBe("Usage out of date");
});
it("retains named model-specific windows and reports unavailable data", () => {
  expect(
    quotaLabel({
      ...account,
      usageLimits: {
        checkedAt: "2026-12-16T01:00:00Z",
        windows: [{ id: "one", kind: "weekly", label: "Weekly Sonnet", usedPercent: 12 }],
      },
    }),
  ).toBe("Weekly Sonnet 88% left");
  expect(quotaLabel({ ...account, signInState: "signedOut" })).toBe("Sign in required");
});

it("fits both labeled allowances in the picker without dropping reset details", () => {
  const selected = {
    ...account,
    usageLimits: {
      checkedAt: "2026-12-16T01:00:00Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          windowDurationMins: 300,
          usedPercent: 15,
          resetsAt: "2026-12-16T06:00:00Z",
        },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 38 },
      ],
    },
  } as const;
  expect(quotaLabel(selected, false, "compact")).toBe("5h 85% · Weekly 62% left");
  expect(quotaWindows(selected.usageLimits)[0]?.reset).toBe("2026-12-16T06:00:00Z");
  expect(quotaLabel(selected)).toBe("Session 85% left · Weekly 62% left");
  expect(quotaLabel(account, false, "compact")).toBe("Weekly 0% · 5h 90% left");
  expect(quotaLabel(selected, true, "compact")).toBe("Usage out of date");
});

it("prioritizes an exhausted model window in compact text and exposes all windows in details", () => {
  const withModel = {
    ...account,
    usageLimits: {
      checkedAt: "2026-12-16T01:00:00Z",
      windows: [
        { id: "session", kind: "session", label: "Session", usedPercent: 10 },
        { id: "week", kind: "weekly", label: "Weekly", usedPercent: 20 },
        { id: "model", kind: "weekly", label: "Weekly Sonnet", usedPercent: 100 },
      ],
    },
  } as const;
  expect(quotaLabel(withModel, false, "compact")).toBe("Weekly Sonnet 0% · Session 90% left +1");
  expect(quotaLabel(withModel)).toContain("Weekly 80% left");
});
