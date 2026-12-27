import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { AgentMachineActivity, AgentMachineStatus } from "./agentPlacement.ts";

const decodeStatus = Schema.decodeUnknownSync(AgentMachineStatus);
const decodeActivity = Schema.decodeUnknownSync(AgentMachineActivity);
const status = { id: "host", status: "connected", matchedProjectCount: 0, projectCount: 1 };
const report = { reportedAt: "2026-12-16T21:00:00.000Z", agents: [] };
const job = {
  id: "check",
  ownerThreadId: "worker",
  projectId: "project",
  peerProjectId: "peer",
  title: "Check contracts",
};

describe("machine activity", () => {
  it("requires phase identity on simultaneous waits for one assignment", () => {
    const wait = { projectId: "project", assignmentId: "build", measurement: "CPU busy" };
    const capacityWaits = ["lint", "compile"].map((phaseId) => ({ ...wait, phaseId }));
    expect(decodeActivity({ ...report, capacityWaits }).capacityWaits).toEqual(capacityWaits);
    expect(() => decodeActivity({ ...report, capacityWaits: [wait] })).toThrow();
    expect(() =>
      decodeActivity({ ...report, capacityWaits: [{ ...wait, phaseId: "" }] }),
    ).toThrow();
  });

  it("keeps legacy status and unknown job lists distinct from an empty list", () => {
    expect(decodeStatus(status)).toStrictEqual(status);
    expect(decodeActivity(report)).not.toHaveProperty("jobs");
    expect(decodeActivity({ ...report, jobs: [] }).jobs).toEqual([]);
  });

  it("preserves host and peer metadata and strips shell commands", () => {
    const activity = {
      ...report,
      agents: [
        {
          projectId: "project",
          projectName: "Contracts",
          peerProjectId: "peer",
          threadId: "worker",
          title: "Verify",
          role: "worker",
        },
      ],
      availableBytes: 0,
      reservedBytes: 1024,
      cpuCount: 2,
      resourcesSampledAt: 123,
      reason: "Busy",
    };
    const host = { ...status, lastReportedAt: report.reportedAt };
    expect(
      decodeStatus({ ...host, activity: { ...activity, jobs: [{ ...job, command: "hidden" }] } }),
    ).toStrictEqual({ ...host, activity: { ...activity, jobs: [job] } });
  });

  it("requires a nonempty owner and bounded job metadata", () => {
    for (const ownerThreadId of ["", "   "]) {
      expect(() => decodeActivity({ ...report, jobs: [{ ...job, ownerThreadId }] })).toThrow();
    }
    for (const key of Object.keys(job)) {
      const jobs = [{ ...job, [key]: "a".repeat(513) }];
      expect(() => decodeActivity({ ...report, jobs })).toThrow();
    }
  });

  it("rejects invalid report times and negative byte counts", () => {
    expect(() => decodeActivity({ ...report, reportedAt: "yesterday" })).toThrow();
    expect(() => decodeActivity({ ...report, reservedBytes: -1 })).toThrow();
    expect(() => decodeActivity({ ...report, availableBytes: -1 })).toThrow();
  });
});

describe("machine turnover", () => {
  const completion = {
    projectId: "project",
    assignmentId: "assignment",
    phaseId: "phase",
    attempt: 1,
    owner: "manager",
    completedAt: report.reportedAt,
    duplicateReceipts: 1,
    delayedReceipts: 0,
  };

  it("preserves individual results without exposing receipts or requiring legacy reports to change", () => {
    expect(decodeActivity(report)).not.toHaveProperty("turnover");
    expect(decodeActivity({ ...report, turnover: [] }).turnover).toEqual([]);
    const turnover = [
      { ...completion, state: "unknown" },
      {
        ...completion,
        state: "waiting",
        reason: "capacity",
        observedAt: report.reportedAt,
        expiresAt: report.reportedAt,
      },
      { ...completion, state: "released", releasedAt: report.reportedAt },
      { ...completion, state: "started", startedAt: report.reportedAt, elapsedMs: 0 },
    ];
    expect(
      decodeActivity({
        ...report,
        turnover: turnover.map((row) => ({ ...row, evidence: "private" })),
      }).turnover,
    ).toEqual(turnover);
  });

  it("rejects invalid timestamps, states, identities and counters", () => {
    for (const invalid of [
      { completedAt: "now" },
      { startedAt: "late" },
      { observedAt: "now" },
      { expiresAt: "later" },
      { releasedAt: "unknown" },
      { state: "sent" },
      { duplicateReceipts: -1 },
      { delayedReceipts: 1.5 },
      { elapsedMs: -1 },
      { owner: " " },
      { attempt: -1 },
    ]) {
      expect(() =>
        decodeActivity({ ...report, turnover: [{ ...completion, state: "unknown", ...invalid }] }),
      ).toThrow();
    }
  });
});
