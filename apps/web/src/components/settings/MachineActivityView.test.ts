import type { AgentMachineStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { activityForCheck, activityPresentation } from "./MachineActivityView";

const reportedAt = "2026-12-16T12:00:00Z";
const now = Date.parse(reportedAt);
const manager = {
  projectId: "a",
  projectName: "Project",
  threadId: "m",
  title: "Build",
  role: "manager",
} as const;
const worker = { ...manager, threadId: "w", role: "worker" } as const;
const job = { id: "job", ownerThreadId: "w", projectId: "a", title: "Tests" };
const status = {
  id: "peer",
  status: "connected",
  matchedProjectCount: 1,
  projectCount: 2,
  activity: {
    reportedAt,
    agents: [manager, worker, { ...worker, projectId: "b", threadId: "w2" }],
    jobs: [job],
    reservedBytes: 0,
    reason: "Release in progress",
  },
} satisfies AgentMachineStatus;

describe("Active work", () => {
  it("groups by Project ID even when names match and excludes jobs from role totals", () => {
    const view = activityPresentation(status, now, false);
    expect(view.summary).toBe("1 manager · 2 workers");
    expect(view.projects.get("a")).toEqual([manager, worker]);
    expect(view.projects.get("b")).toHaveLength(1);
    expect(view.jobs).toEqual([job]);
    expect(view.resources).toBe("0.0 GiB reserved");
    expect(view.reason).toBe("Release in progress");
  });

  it("only says idle when both agents and supervised jobs are known empty", () => {
    const empty = { ...status, activity: { reportedAt, agents: [] } };
    expect(activityPresentation(empty, now, false)).toMatchObject({
      summary: "No active agents",
      jobsUnknown: true,
      idle: false,
    });
    expect(
      activityPresentation({ ...empty, activity: { ...empty.activity, jobs: [] } }, now, false)
        .summary,
    ).toBe("Idle");
    expect(
      activityPresentation({ ...empty, activity: { ...empty.activity, jobs: [job] } }, now, false)
        .summary,
    ).toBe("Supervised jobs running");
  });

  it("keeps the report time but drops old counts and measurements after expiry or failure", () => {
    for (const view of [
      activityPresentation(status, now + 120_000, false),
      activityPresentation(status, now, true),
      activityPresentation({ ...status, status: "offline" }, now, false),
    ]) {
      expect(view.summary).toContain("Activity unknown");
      expect(view.lastReport).toBe(new Date(now).toLocaleString());
      expect(view.projects.size).toBe(0);
      expect(view.jobs).toBeUndefined();
      expect(view.resources).toBe("");
      expect(view.reason).toBeUndefined();
    }
  });

  it("keeps failed activity unavailable through retries until a fresh result arrives", () => {
    const idle = { ...status, activity: { reportedAt, agents: [], jobs: [] } };
    for (const peer of [status, idle]) {
      const success = {
        phase: "done",
        statuses: new Map([[peer.id, peer]]),
        checkedAt: now,
      } as const;
      const failed = { ...success, phase: "failed", error: "Disconnected" } as const;
      const retry = { ...failed, phase: "checking" } as const;
      const repeated = { ...retry, phase: "failed", error: "Timed out" } as const;
      // Automatic polls leave the previous phase intact, manual refresh marks it checking.
      for (const check of [failed, retry, repeated, { ...repeated, phase: "checking" } as const]) {
        const view = activityForCheck(check, peer.id, now + 1);
        expect(view.summary).toContain("Activity unknown");
        expect(view.lastReport).toBe(new Date(now).toLocaleString());
        expect(view.idle).toBe(false);
        expect(view.projects.size).toBe(0);
        expect(view.jobs).toBeUndefined();
        expect(view.resources).toBe("");
        expect(view.reason).toBeUndefined();
      }
      const expired = { ...success, checkedAt: now + 60_001 };
      expect(activityForCheck(expired, peer.id, now).summary).toContain("Activity unknown");
      const recovered = {
        ...expired,
        statuses: new Map([
          [
            peer.id,
            {
              ...peer,
              activity: { ...peer.activity, reportedAt: new Date(expired.checkedAt).toISOString() },
            },
          ],
        ]),
      };
      expect(activityForCheck(recovered, peer.id, expired.checkedAt).summary).toBe(
        peer === idle ? "Idle" : "1 manager · 2 workers",
      );
    }
  });

  it("expires older host measurements independently of the activity report", () => {
    const activity = {
      reportedAt,
      agents: [worker],
      availableBytes: 2 ** 30,
      cpuCount: 4,
      resourcesSampledAt: now - 59_000,
    };
    const current = { ...status, activity };
    expect(activityPresentation(current, now, false).resources).toBe(
      "1.0 GiB available · 4 logical CPUs",
    );
    const later = activityPresentation(current, now + 2_000, false);
    expect(later.resources).toBe("");
    expect(later.projects.get("a")).toEqual([worker]);
  });

  it("shows the last contact for a peer without activity support", () => {
    const { activity: _, ...legacy } = status;
    const view = activityPresentation({ ...legacy, lastReportedAt: reportedAt }, now, false);
    expect(view.summary).toBe("No activity report · Activity unknown");
    expect(view.lastReport).toBe(new Date(now).toLocaleString());
  });

  it("reports only current evidence when idle, preserving zero and an explicit reason", () => {
    const activity = {
      reportedAt,
      agents: [],
      jobs: [],
      availableBytes: 0,
      reservedBytes: 2 ** 30,
      resourcesSampledAt: now - 60_000,
    };
    const peer = { ...status, matchedProjectCount: 0, activity };
    expect(activityPresentation(peer, now, false)).toMatchObject({
      idle: true,
      jobsUnknown: false,
      resources: "0.0 GiB available · 1.0 GiB reserved",
      reason: "No matching Projects",
    });
    expect(
      activityPresentation(
        { ...peer, activity: { ...activity, reason: "Release in progress" } },
        now + 1,
        false,
      ),
    ).toMatchObject({
      reason: "Release in progress",
      resources: "",
    });
    expect(activityPresentation({ ...status, activity }, now, false).reason).toBeUndefined();
    expect(
      activityPresentation(
        { ...status, activity: { ...activity, reservedBytes: 1024 } },
        now,
        false,
      ).resources,
    ).toContain("<0.1 GiB reserved");
    expect(activityPresentation(peer, now, true)).toMatchObject({
      idle: false,
      jobsUnknown: false,
      reason: undefined,
    });
  });
});
