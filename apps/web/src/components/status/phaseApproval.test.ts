import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { approvalReceipt, phaseApproval } from "./phaseApproval";

const manager = ThreadId.make("manager");
const worker = ThreadId.make("worker");
const input = {
  projectId: ProjectId.make("project"),
  destinationId: "office",
  managers: [manager],
  workers: [worker],
  manager,
  worker,
  assignment: "build",
  phase: "review",
  action: " Check the result ",
  prerequisites: [],
};

it("binds a manual worker approval to the selected Project and destination", () => {
  expect(phaseApproval(input)).toEqual({
    projectId: input.projectId,
    destinationId: "office",
    managerId: manager,
    nextWorkerId: worker,
    assignmentId: "build",
    phaseId: "review",
    action: "Check the result",
    results: [],
  });
  for (const change of [
    { managers: [] },
    { workers: [] },
    { action: " " },
    { assignment: " " },
    { phase: " " },
    { worker: "" },
  ]) {
    expect(phaseApproval({ ...input, ...change })).toBeUndefined();
  }
});

it("requires exact prerequisite requests for a manager phase", () => {
  const phase = { ...input, worker: "", prerequisites: [{ worker, request: "request" }] };
  expect(phaseApproval(phase)?.results).toEqual([
    { workerId: worker, requestId: MessageId.make("request") },
  ]);
  expect(phaseApproval({ ...phase, workers: [] })).toBeUndefined();
  expect(phaseApproval({ ...phase, prerequisites: [{ worker, request: " " }] })).toBeUndefined();
});

it("only acknowledges the exact approval receipt", () => {
  const command = CommandId.make("decision");
  expect(approvalReceipt(command, { sequence: 7, managerPhaseDecisionId: command })).toContain(
    "sequence 7",
  );
  for (const receipt of [
    undefined,
    { sequence: 7 },
    { sequence: 7, managerPhaseDecisionId: CommandId.make("other") },
  ]) {
    expect(approvalReceipt(command, receipt)).toContain("Approval unconfirmed");
  }
});
