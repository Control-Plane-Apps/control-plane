import type { ProjectStatus } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { creatorLookup, routeAgent } from "./agentRouting.ts";

const row = (id: string, agents: string[], extra: Partial<ProjectStatus> = {}) =>
  ({ id, agents, ...extra }) as unknown as ProjectStatus;
const creators = (map: Record<string, string | null>) => (id: string) => map[id];
const chain = creators({ worker: "lead", lead: "manager", manager: "home" });

describe("routeAgent", () => {
  it("prefers the agent's own lines and returns all of them", () => {
    const rows = [row("a", ["worker"]), row("b", ["manager"]), row("c", ["worker", "lead"])];
    expect(routeAgent("worker", "home", rows, chain)).toEqual({
      kind: "routed",
      statusIds: ["a", "c"],
      via: "worker",
    });
  });

  it("climbs to the nearest linked creator and never matches the coordinator", () => {
    expect(
      routeAgent("worker", "home", [row("top", ["home"]), row("b", ["manager"])], chain),
    ).toEqual({ kind: "routed", statusIds: ["b"], via: "manager" });
    expect(routeAgent("worker", "home", [row("top", ["home"])], chain)).toEqual({
      kind: "unrouted",
      agentThreadId: "manager",
    });
  });

  it("skips dismissed and scheduled lines", () => {
    const rows = [
      row("gone", ["worker"], { dismissedAt: "2026-01-01T00:00:00.000Z" as never }),
      row("daily", ["worker"], { scheduleId: "s" as never }),
    ];
    expect(routeAgent("worker", "home", rows, chain).kind).toBe("unrouted");
  });

  it("stops at cycles and at threads this Project does not know", () => {
    expect(routeAgent("a", "home", [], creators({ a: "b", b: "a" }))).toEqual({ kind: "unowned" });
    expect(routeAgent("a", "home", [], creators({ a: "a" }))).toEqual({ kind: "unowned" });
    expect(routeAgent("a", "home", [row("x", ["b"])], creators({ a: "b" }))).toEqual({
      kind: "unowned",
    });
    expect(routeAgent("home", "home", [row("x", ["home"])], chain)).toEqual({ kind: "unowned" });
  });
});

describe("creatorLookup", () => {
  it("trusts this Project's record first, then the snapshot, then its own threads", () => {
    const creatorOf = creatorLookup({
      projectId: "p",
      records: [
        { threadId: "placed", homeProjectId: "p", creatorThreadId: "home" },
        { threadId: "foreign", homeProjectId: "q", creatorThreadId: "home" },
      ],
      snapshot: new Map([
        ["placed", "wrong"],
        ["native", "placed"],
      ]),
      local: new Map([
        ["mine", { projectId: "p", createdByThreadId: null }],
        ["theirs", { projectId: "q", createdByThreadId: "home" }],
        ["foreign", { projectId: "p", createdByThreadId: "home" }],
      ]),
    });
    expect(["placed", "native", "mine", "theirs", "foreign", "gone"].map(creatorOf)).toEqual([
      "home",
      "placed",
      null,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
