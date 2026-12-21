import type { ClaudePlanState } from "@t3tools/contracts";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  accountsSections,
  buildUsageMeter,
  claudeOutSuggestion,
  meterRingLabel,
  meterSummary,
  pickMeterRing,
  shortDuration,
} from "./usageMeter";

const HOUR = 3_600_000;

function window(kind: "session" | "weekly" | "monthly", usedPercent: number, resetsInHours = 2) {
  return {
    id: kind,
    kind,
    label: kind,
    usedPercent,
    resetsAt: new Date(Date.UTC(2026, 11, 18) + resetsInHours * HOUR).toISOString(),
  };
}

function account(
  driver: string,
  key: string,
  windows: ReturnType<typeof window>[],
  displayName: string | null = null,
): LimitAccount {
  return {
    key,
    driver,
    displayName,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: { checkedAt: "2026-12-18T00:00:00.000Z", windows },
  } as unknown as LimitAccount;
}

function plans(projects: string): ClaudePlanState {
  return {
    instanceId: "claudeAgent",
    ownerEnvironmentId: "env-1",
    accounts: [
      {
        id: "work",
        label: "Work",
        configDir: "",
        signInState: "signedIn",
        usageLimits: {
          checkedAt: "2026-12-18T00:00:00.000Z",
          windows: [window("session", 100), window("weekly", 30)],
        },
      },
      {
        id: "personal",
        label: "Personal",
        configDir: "",
        signInState: "signedIn",
        usageLimits: {
          checkedAt: "2026-12-18T00:00:00.000Z",
          windows: [window("session", 12, 4), window("weekly", 5)],
        },
      },
    ],
    assistant: { accountId: "work", revision: 1 },
    projects: { accountId: projects, revision: 1 },
    machines: [],
  } as unknown as ClaudePlanState;
}

describe("buildUsageMeter", () => {
  it("orders providers and reads each account's tightest window", () => {
    const meter = buildUsageMeter(
      [
        account("grok", "g", [window("monthly", 4)]),
        account("codex", "c", [window("session", 12), window("weekly", 27)]),
        account("claudeAgent", "a", [window("session", 38), window("weekly", 59)]),
      ],
      null,
    );
    expect(meter.map((provider) => provider.driver)).toEqual(["claudeAgent", "codex", "grok"]);
    expect(meter.map((provider) => provider.remaining)).toEqual([41, 73, 96]);
    expect(meter[0]!.primary.windows.map((entry) => entry.label)).toEqual(["Session", "Weekly"]);
    expect(meterSummary(meter)).toBe("Claude 41% left, Codex 73% left, Grok 96% left");
  });

  it("uses Claude plans in place of native reads and follows the plan in use", () => {
    const meter = buildUsageMeter(
      [account("claudeAgent", "native", [window("session", 10)])],
      plans("work"),
    );
    const claude = meter[0]!;
    expect(claude.switchable).toBe(true);
    expect(claude.accounts.map((entry) => entry.label)).toEqual(["Work", "Personal"]);
    expect(claude.primary.label).toBe("Work");
    expect(claude.out).toBe(true);
    expect(meterSummary(meter)).toBe("Claude out");

    const suggestion = claudeOutSuggestion(meter);
    expect(suggestion?.out.label).toBe("Work");
    expect(suggestion?.alternative?.label).toBe("Personal");
    expect(suggestion?.alternative?.remaining).toBe(88);
  });

  it("suggests nothing while the plan in use still has room", () => {
    expect(claudeOutSuggestion(buildUsageMeter([], plans("personal")))).toBeNull();
  });

  it("describes the account with the most left when there is no choice to read", () => {
    const meter = buildUsageMeter(
      [
        account("codex", "c1", [window("weekly", 90)], "Work"),
        account("codex", "c2", [window("weekly", 5)], "Personal"),
      ],
      null,
    );
    expect(meter[0]!.primary.label).toBe("Personal");
    expect(meter[0]!.remaining).toBe(95);
  });
});

describe("pickMeterRing", () => {
  const meter = buildUsageMeter(
    [
      account("codex", "c", [window("session", 12), window("weekly", 27)]),
      account("claudeAgent", "a", [window("session", 38), window("weekly", 59)]),
    ],
    null,
  );

  it("shows Claude until the 7-day totals answer, naming the window that binds", () => {
    const pick = pickMeterRing(meter, null);
    expect(pick).toMatchObject({ driver: "claudeAgent", remainingPct: 41, windowKind: "weekly" });
    expect(meterRingLabel(pick)).toBe("Usage. Claude 41% left this week");
  });

  it("follows the most used provider and says when its session window binds", () => {
    const pick = pickMeterRing(meter, [
      { provider: "claude", totalTokens: 10 },
      { provider: "codex", totalTokens: 20 },
    ]);
    expect(pick).toMatchObject({ driver: "codex", remainingPct: 73, windowKind: "weekly" });
    const sessionTight = buildUsageMeter(
      [account("codex", "c", [window("session", 80), window("weekly", 27)])],
      null,
    );
    expect(meterRingLabel(pickMeterRing(sessionTight, null))).toBe(
      "Usage. Codex 20% left this session",
    );
  });

  it("reads the plan in use and says out when it is empty", () => {
    const pick = pickMeterRing(buildUsageMeter([], plans("work")), null);
    expect(pick?.out).toBe(true);
    expect(meterRingLabel(pick)).toBe("Usage. Claude out");
    expect(meterRingLabel(pickMeterRing(buildUsageMeter([], plans("personal")), null))).toBe(
      "Usage. Claude 88% left this session",
    );
    expect(meterRingLabel(null)).toBe("Usage");
  });
});

describe("accountsSections", () => {
  it("titles multi-account providers and shows only the Claude plan in use", () => {
    const sections = accountsSections(
      buildUsageMeter(
        [
          account("codex", "c1", [window("weekly", 27)], "Work"),
          account("codex", "c2", [window("weekly", 5)], "Personal"),
          account("grok", "g", [window("monthly", 4)]),
          account("antigravity", "ag", [window("weekly", 16)]),
        ],
        plans("work"),
      ),
    );
    expect(sections.map((section) => section.title)).toEqual(["Codex", null]);
    expect(sections[1]!.rows.map((row) => row.label)).toEqual([
      "Claude Work",
      "Antigravity",
      "Grok",
    ]);
    expect(sections[1]!.rows[0]!.account).toMatchObject({ selected: true, planAccountId: "work" });
  });

  it("follows the switch: the other plan replaces the row, never joins it", () => {
    const rows = (projects: string) =>
      accountsSections(buildUsageMeter([], plans(projects))).flatMap((section) =>
        section.rows.map((row) => row.label),
      );
    expect(rows("work")).toEqual(["Claude Work"]);
    expect(rows("personal")).toEqual(["Claude Personal"]);
    expect(rows("work")).toEqual(["Claude Work"]);
    // The picker still offers the plan not in use, and the out card can suggest it.
    const claude = buildUsageMeter([], plans("work"))[0]!;
    expect(claude.accounts.map((entry) => entry.planAccountId)).toEqual(["work", "personal"]);
  });

  it("ignores every host Claude read once two plans are known", () => {
    const meter = buildUsageMeter(
      [
        account("claudeAgent", "host-no-email", [window("session", 1)]),
        account("claudeAgent", "host-other", [window("session", 2)], "Someone else"),
      ],
      plans("personal"),
    );
    expect(accountsSections(meter).flatMap((section) => section.rows.map((r) => r.label))).toEqual([
      "Claude Personal",
    ]);
  });

  it("keeps Codex accounts read-only until the server can select them (E3)", () => {
    const [codex] = accountsSections(
      buildUsageMeter(
        [
          account("codex", "c1", [window("weekly", 27)], "Work"),
          account("codex", "c2", [window("weekly", 5)], "Personal"),
        ],
        plans("work"),
      ),
    );
    expect(codex!.rows.every((row) => !row.provider.switchable)).toBe(true);
    expect(codex!.rows.every((row) => row.account.planAccountId === null)).toBe(true);
    expect(codex!.rows.some((row) => row.account.selected)).toBe(false);
  });
});

describe("shortDuration", () => {
  it("drops detail as the reset gets further away", () => {
    expect(shortDuration(2 * HOUR + 10 * 60_000)).toBe("2h 10m");
    expect(shortDuration(3 * 24 * HOUR + 4 * HOUR)).toBe("3d 4h");
    expect(shortDuration(5 * 24 * HOUR + 3 * HOUR)).toBe("5d");
    expect(shortDuration(12 * 60_000)).toBe("12m");
  });
});
