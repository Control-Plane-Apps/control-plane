// @effect-diagnostics nodeBuiltinImport:off - synthetic offline checks.
import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import { reconsiderProjects } from "./approvedBacklogEvents.ts";

const projects = [
  { projectId: "z", hasPending: true, stopped: false },
  { projectId: "paused", hasPending: true, stopped: true },
  { projectId: "empty", hasPending: false, stopped: false },
  { projectId: "a", hasPending: true, stopped: false },
] as const;

test("each named event affects only its pending, running project", () => {
  for (const kind of ["receipt", "unblocked", "restart", "capacity-released"] as const) {
    const events = ["z", "paused", "empty", "unknown"].map((projectId) => ({ kind, projectId }));
    NodeAssert.deepEqual(reconsiderProjects(events, projects), ["z"]);
  }
});

test("missing targets on receipts and unblock events never wake projects", () => {
  NodeAssert.deepEqual(reconsiderProjects([], projects), []);
  NodeAssert.deepEqual(
    reconsiderProjects(
      [
        { kind: "receipt", projectId: null },
        { kind: "unblocked", projectId: null },
      ],
      projects,
    ),
    [],
  );
});

test("global restart and capacity release include all eligible projects once", () => {
  for (const kind of ["restart", "capacity-released"] as const) {
    NodeAssert.deepEqual(
      reconsiderProjects(
        [
          { kind: "receipt", projectId: "z" },
          { kind, projectId: null },
        ],
        projects,
      ),
      ["a", "z"],
    );
  }
});

test("duplicate projects and reordered deliveries yield the same sorted IDs", () => {
  const events = [
    { kind: "receipt", projectId: "z" },
    { kind: "unblocked", projectId: "a" },
    { kind: "receipt", projectId: "a" },
  ] as const;
  NodeAssert.deepEqual(reconsiderProjects(events, [...projects, ...projects]), ["a", "z"]);
  NodeAssert.deepEqual(reconsiderProjects(events.toReversed(), projects.toReversed()), ["a", "z"]);
});
