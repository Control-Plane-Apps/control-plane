import type { AgentMachineStatus, AgentMachineTurnover } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { agentMachineStatusesById } from "./AgentMachinesSettings.logic";
import type { AgentMachinesCheckState } from "./AgentMachinesSettings";
import { MachineActivityView } from "./MachineActivityView";

vi.mock("~/state/entities", () => ({ useThreadShell: () => null }));
vi.mock("~/state/environments", () => ({ useEnvironment: () => null }));

const machine = {
  id: "peer",
  label: "Build machine",
  baseUrl: "https://example.test",
  enabled: true,
  preference: 50,
} as const;
const placement = {
  mode: "balanced",
  machines: { peer: machine },
  singleMachineId: null,
  localPreference: 50,
  allowLocalFallback: true,
} as const;
const reportedAt = "2026-12-16T12:00:00.000Z";
const now = Date.parse(reportedAt);
const completion = {
  projectId: "a",
  assignmentId: "build",
  phaseId: "tests",
  attempt: 1,
  owner: "manager",
  completedAt: new Date(now - 5000).toISOString(),
  state: "unknown",
  duplicateReceipts: 0,
  delayedReceipts: 0,
} satisfies AgentMachineTurnover;
const started = {
  ...completion,
  state: "started",
  startedAt: new Date(now - 3750).toISOString(),
  elapsedMs: 1250,
} as const;

function view(
  turnover?: readonly AgentMachineTurnover[],
  changes: Partial<AgentMachinesCheckState> = {},
) {
  const peer: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    matchedProjectCount: 2,
    projectCount: 2,
    activity: {
      reportedAt,
      jobs: [],
      agents: [
        {
          projectId: "a",
          projectName: "Example",
          threadId: "w",
          title: "Still running",
          role: "worker",
        },
      ],
      ...(turnover && { turnover }),
    },
  };
  return (
    <MachineActivityView
      machines={[machine]}
      placement={placement}
      check={{ phase: "done", statuses: new Map([[machine.id, peer]]), checkedAt: now, ...changes }}
    />
  );
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

describe("mounted machine turnover", () => {
  let renderer: ReactTestRenderer;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", { setInterval, clearInterval });
    vi.stubGlobal("document", new EventTarget());
    act(() => {
      renderer = create(view());
    });
  });
  afterEach(() => {
    act(() => renderer.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps two mounted clients independent across peer loss, recovery and fresh idle reports", () => {
    let second!: ReactTestRenderer;
    const connected = {
      id: machine.id,
      status: "connected",
      matchedProjectCount: 1,
      projectCount: 1,
    } as const;
    const running = (projectId: string, title: string): AgentMachineStatus => ({
      ...connected,
      activity: {
        reportedAt: new Date(Date.now()).toISOString(),
        agents: [{ projectId, projectName: projectId, threadId: "same-id", title, role: "worker" }],
        jobs: [],
      },
    });
    const report = (status: AgentMachineStatus) =>
      view(undefined, { checkedAt: Date.now(), statuses: agentMachineStatusesById([status]) });
    act(() => {
      renderer.update(report(running("Alpha", "Check export")));
      second = create(report(running("Beta", "Review design")));
    });
    try {
      expect(text(renderer.root)).toContain("Check export");
      expect(text(renderer.root)).not.toContain("Review design");
      expect(text(second.root)).toContain("Review design");
      expect(text(second.root)).not.toContain("Check export");
      act(() => {
        vi.advanceTimersByTime(5000);
        renderer.update(report({ ...connected, status: "offline", lastReportedAt: reportedAt }));
      });
      expect(text(renderer.root)).toContain("Offline");
      expect(text(renderer.root)).toContain("Activity unknown");
      expect(text(renderer.root)).not.toContain("Check export");
      expect(text(second.root)).toContain("Review design");
      act(() => {
        vi.advanceTimersByTime(5000);
        renderer.update(report(running("Alpha", "Recheck export")));
      });
      expect(text(renderer.root)).toContain("Recheck export");
      expect(text(renderer.root)).not.toContain("Offline");
      act(() => {
        vi.advanceTimersByTime(55000);
        renderer.update(
          report({
            ...connected,
            activity: {
              reportedAt: new Date(Date.now()).toISOString(),
              agents: [],
              jobs: [],
              reason: "Release in progress",
            },
          }),
        );
      });
      expect(text(renderer.root)).toContain("Idle");
      expect(text(renderer.root)).toContain("Release in progress");
      expect(text(renderer.root)).not.toContain("No reason");
      expect(text(second.root)).toContain("Stale report");
      expect(text(second.root)).not.toContain("Review design");
      act(() =>
        second.update(
          report({
            ...connected,
            activity: {
              reportedAt: new Date(Date.now()).toISOString(),
              agents: [],
              jobs: [],
            },
          }),
        ),
      );
      expect(text(second.root)).toContain("No reason for inactivity reported.");
      expect(text(second.root)).not.toContain("Release in progress");
      expect(text(renderer.root)).toContain("Release in progress");
    } finally {
      act(() => second.unmount());
    }
  });

  it("updates staggered completions independently while a sibling remains active", () => {
    expect(text(renderer.root)).toContain("Turnover unknown");
    const secondCompletion = {
      ...completion,
      assignmentId: "review",
      completedAt: new Date(now - 2000).toISOString(),
    } as const;
    const sibling = {
      ...secondCompletion,
      state: "waiting",
      observedAt: "2026-12-16T12:00:00.000Z",
      expiresAt: "2026-12-16T12:00:10.000Z",
      reason: "capacity",
    } as const;
    const other = {
      ...completion,
      projectId: "b",
      reason: "Ambiguous start",
      duplicateReceipts: 2,
      delayedReceipts: 1,
    };
    act(() => renderer.update(view([completion])));
    expect(text(renderer.root)).toContain("Next start unknown");
    act(() => renderer.update(view([started, sibling, other])));
    const rows = () => renderer.root.findAllByType("li").map(text);
    expect(rows()).toEqual([
      expect.stringContaining("Still running"),
      expect.stringContaining("Next start after 1.25 s"),
      expect.stringContaining("Waiting · capacity"),
      expect.stringContaining("Project b"),
    ]);
    expect(rows()[3]).toContain("Next start unknown · Ambiguous start");
    expect(rows()[3]).toContain("2 duplicate · 1 delayed");
    act(() =>
      renderer.update(
        view([
          started,
          {
            ...secondCompletion,
            state: "started",
            startedAt: sibling.completedAt,
            elapsedMs: 0,
          },
          other,
        ]),
      ),
    );
    expect(rows()[1]).toContain("Next start after 1.25 s");
    expect(rows()[2]).toContain("Next start after 0 ms");
    expect(text(renderer.root)).not.toContain("capacity");
    expect(text(renderer.root)).toContain("0 managers · 1 worker");
  });

  it("does not turn missing, conflicting or ambiguous evidence into starts", () => {
    const rows: AgentMachineTurnover[] = [
      { ...completion, state: "started" },
      { ...started, elapsedMs: 1 },
      { ...started, reason: "Claimed" },
      { ...started, state: "unknown" },
      { ...started, delayedReceipts: 1 },
      { ...completion, state: "waiting" },
      { ...completion, reason: "Sent" },
      { ...completion, reason: "Claimed" },
    ];
    act(() => renderer.update(view(rows.map((row, attempt) => ({ ...row, attempt })))));
    expect(text(renderer.root).match(/Next start unknown/g)).toHaveLength(rows.length);
    expect(text(renderer.root)).not.toContain("Next start after");
    act(() => renderer.update(view([])));
    expect(text(renderer.root)).toContain("No completions reported");
  });

  it("suppresses turnover on failure, through retries and when a mounted report expires", () => {
    for (const phase of ["failed", "checking"] as const) {
      act(() => renderer.update(view([started], { phase, error: "Disconnected" })));
      expect(text(renderer.root)).toContain("Activity unknown");
      expect(text(renderer.root)).not.toContain("Next start");
    }
    act(() => renderer.update(view([started])));
    expect(text(renderer.root)).toContain("Next start after 1.25 s");
    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(text(renderer.root)).toContain("Stale report");
    expect(text(renderer.root)).not.toContain("Next start");
  });
});
