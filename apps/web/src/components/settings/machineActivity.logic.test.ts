import type { AgentMachineStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canLinkActivityThread,
  dispatchConstraint,
  machineActivityState,
} from "./machineActivity.logic";

const now = Date.parse("2026-12-16T12:00:00Z");
const reportedAt = new Date(now).toISOString();

const connected: AgentMachineStatus = {
  id: "office",
  status: "connected",
  matchedProjectCount: 1,
  projectCount: 1,
  lastReportedAt: reportedAt,
};
const running: AgentMachineStatus = {
  ...connected,
  activity: {
    reportedAt,
    agents: [
      {
        projectId: "project",
        projectName: "Project",
        threadId: "worker",
        title: "Check changes",
        role: "worker",
      },
    ],
    jobs: [{ id: "test", ownerThreadId: "worker", projectId: "project", title: "Tests" }],
  },
};

describe("machine activity", () => {
  it("links only a native thread on the reporting peer in the matched peer Project", () => {
    const shell = { environmentId: "office", projectId: "peer", id: "worker", archivedAt: null };
    expect(canLinkActivityThread("office", "peer", "worker", shell)).toBe(true);
    for (const candidate of [
      null,
      { ...shell, environmentId: "other" },
      { ...shell, projectId: "home" },
      { ...shell, id: "other" },
      { ...shell, archivedAt: reportedAt },
      { ...shell, remoteAgent: {} },
    ]) {
      expect(canLinkActivityThread("office", "peer", "worker", candidate)).toBe(false);
    }
    expect(canLinkActivityThread("office", undefined, "worker", shell)).toBe(false);
  });

  it("shows ongoing work to both clients even if one disables dispatch", () => {
    const clients = [
      { enabled: false, status: running },
      { enabled: true, status: { ...running } },
    ];
    for (const client of clients) {
      expect(machineActivityState(client.status, now)).toBe("fresh");
    }
  });

  it("treats missing reports and offline clients with cached work as unavailable", () => {
    expect(machineActivityState(undefined, now)).toBe("unavailable");
    expect(machineActivityState(connected, now)).toBe("unavailable");
    expect(machineActivityState({ ...running, status: "offline" }, now)).toBe("unavailable");
  });

  it("ages the snapshot even when a second client has just polled the machine", () => {
    const later = now + 60_001;
    const second = { ...running, lastReportedAt: new Date(later).toISOString() };
    expect(machineActivityState(running, now + 60_000)).toBe("fresh");
    expect(machineActivityState(running, later)).toBe("stale");
    expect(machineActivityState(second, later)).toBe("stale");
  });

  it("rejects future and invalid report times", () => {
    expect(machineActivityState(running, now - 1)).toBe("stale");
    const invalid = { ...connected, activity: { reportedAt: "invalid", agents: [] } };
    expect(machineActivityState(invalid, now)).toBe("unavailable");
  });

  it("accepts an empty completion report while the other client's old work expires", () => {
    const later = now + 60_001;
    const completed = {
      ...connected,
      activity: { reportedAt: new Date(later).toISOString(), agents: [], jobs: [] },
    };
    expect(machineActivityState(completed, later)).toBe("fresh");
    expect(machineActivityState(running, later)).toBe("stale");
    expect(machineActivityState({ ...connected, activity: { reportedAt, agents: [] } }, now)).toBe(
      "fresh",
    );
  });
});

describe("dispatch constraints", () => {
  const office = {
    enabled: true,
    preference: 0,
    baseUrl: "https://office.test",
    label: "Office",
  } as const;
  const placement = {
    mode: "balanced",
    machines: { office },
    singleMachineId: null,
    allowLocalFallback: true,
    localPreference: 50,
  } as const;

  it("uses the active mode and gives disabled dispatch precedence", () => {
    expect(dispatchConstraint(placement, "office")).toBe("Manual dispatch only");
    expect(
      dispatchConstraint(
        { ...placement, machines: { office: { ...office, enabled: false } } },
        "office",
      ),
    ).toBe("Dispatch disabled");
    expect(dispatchConstraint({ ...placement, mode: "local" }, "office")).toBe(
      "Local dispatch only",
    );
    const single = { ...placement, mode: "single" } as const;
    expect(dispatchConstraint(single, "office")).toBe("Another machine is selected");
    expect(dispatchConstraint({ ...single, singleMachineId: "office" }, "office")).toBeNull();
  });

  it("distinguishes exclusion from priority orders and Project-specific selection", () => {
    const priority = { ...placement, mode: "priority" } as const;
    expect(dispatchConstraint(priority, "office")).toBe("Outside all machine priority orders");
    expect(
      dispatchConstraint({ ...priority, projectMachineOrders: { p: ["office"] } }, "office"),
    ).toBe("Only selected for specific Projects");
    expect(dispatchConstraint({ ...priority, machineOrder: ["office"] }, "office")).toBeNull();
  });
});
