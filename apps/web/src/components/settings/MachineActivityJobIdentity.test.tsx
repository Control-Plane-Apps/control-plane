import type { AgentMachineActivity, AgentMachineStatus, ScopedThreadRef } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { MachineActivityView } from "./MachineActivityView";

const machine = {
  id: "build",
  label: "Build",
  baseUrl: "https://build.test",
  enabled: true,
  preference: 50 as const,
};
const first = {
  projectId: "atlas",
  projectName: "Atlas",
  peerProjectId: "native-a",
  threadId: "first",
  title: "Review",
  role: "worker",
} as const;
const second = { ...first, threadId: "second" };
const third = {
  ...first,
  projectId: "beta",
  projectName: "Beta",
  peerProjectId: "native-b",
  threadId: "third",
};
const owners = [first, second, third];

vi.mock("~/state/environments", () => ({
  useEnvironment: () => ({ connection: { phase: "connected" } }),
}));
vi.mock("~/state/entities", () => ({
  useThreadShell: ({ environmentId, threadId }: ScopedThreadRef) => {
    const owner = owners.find((entry) => entry.threadId === threadId);
    return owner && environmentId === machine.id
      ? {
          environmentId,
          id: threadId,
          projectId: owner.peerProjectId,
          title: owner.title,
          archivedAt: null,
        }
      : null;
  },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ params, children }: { params: ScopedThreadRef; children: ReactNode }) => (
    <a href={`/${params.environmentId}/${params.threadId}`}>{children}</a>
  ),
}));

function job(id: string, owner: (typeof owners)[number]) {
  return {
    id,
    title: "Check",
    projectId: owner.projectId,
    peerProjectId: owner.peerProjectId,
    ownerThreadId: owner.threadId,
  };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function report(
  jobs: NonNullable<AgentMachineActivity["jobs"]>,
  agents: AgentMachineActivity["agents"] = owners,
) {
  const status: AgentMachineStatus = {
    id: machine.id,
    status: "connected",
    matchedProjectCount: 2,
    projectCount: 2,
    activity: { agents, jobs, reportedAt: new Date().toISOString() },
  };
  const view = (
    <MachineActivityView
      machines={[machine]}
      placement={{
        mode: "balanced",
        machines: { build: machine },
        singleMachineId: null,
        localPreference: 50,
        allowLocalFallback: true,
      }}
      check={{ phase: "done", statuses: new Map([[machine.id, status]]), checkedAt: Date.now() }}
    />
  );
  if (!renderer) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", { setInterval, clearInterval });
    vi.stubGlobal("document", new EventTarget());
  }
  act(() => {
    if (renderer) renderer.update(view);
    else renderer = create(view);
  });
  const root = renderer!.root;
  return {
    heading: root
      .findAllByType("h5")
      .map(text)
      .find((label) => label.startsWith("Supervised jobs")),
    rows: root
      .findAllByType("li")
      .filter((row) => text(row).startsWith("Check "))
      .map((row) => ({
        label: text(row),
        links: row.findAllByType("a").map((link) => link.props.href),
      })),
  };
}

it("keeps separate same-title jobs and owners distinct through reorder and completion", () => {
  const a = job("a", first);
  const b = job("b", first);
  const c = job("c", second);
  const d = job("d", third);
  const one = { label: "Check Project Atlas · Owner Review", links: ["/build/first"] };
  const two = { ...one, links: ["/build/second"] };
  const three = { label: "Check Project Beta · Owner Review", links: ["/build/third"] };
  expect(report([d, a, c, b])).toEqual({
    heading: "Supervised jobs (4)",
    rows: [three, one, two, one],
  });
  expect(report([b, d, c])).toEqual({ heading: "Supervised jobs (3)", rows: [one, three, two] });
});

it("does not substitute a same-title owner when the thread belongs to another native Project", () => {
  const wrong = { ...job("a", first), ownerThreadId: third.threadId };
  const ambiguous = { ...second, peerProjectId: third.peerProjectId };
  expect(report([wrong, job("b", third)], [first, ambiguous, third]).rows).toEqual([
    { label: "Check Project unknown · Owner unknown", links: [] },
    { label: "Check Project Beta · Owner Review", links: ["/build/third"] },
  ]);
});

it("counts repeated observations once while preserving another job by the same owner", () => {
  const a = job("a", first);
  const b = job("b", third);
  expect(report([a, b, { ...a }, job("c", first), { ...b }])).toEqual({
    heading: "Supervised jobs (3)",
    rows: [
      { label: "Check Project Atlas · Owner Review", links: ["/build/first"] },
      { label: "Check Project Beta · Owner Review", links: ["/build/third"] },
      { label: "Check Project Atlas · Owner Review", links: ["/build/first"] },
    ],
  });
});

it("drops all previous owner links after overlapping job IDs disappear from a fresh report", () => {
  report([job("shared", first), job("shared", second), job("shared", third)]);
  expect(report([job("next", second)])).toEqual({
    heading: "Supervised jobs (1)",
    rows: [{ label: "Check Project Atlas · Owner Review", links: ["/build/second"] }],
  });
});
