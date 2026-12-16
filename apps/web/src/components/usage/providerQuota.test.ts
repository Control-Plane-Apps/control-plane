import { expect, it } from "vite-plus/test";
import type { ClaudeAccount } from "@t3tools/contracts";
import { quotaLabel } from "./providerQuota";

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
