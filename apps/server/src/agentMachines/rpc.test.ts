import { expect, it } from "@effect/vitest";
import {
  type AgentMachineStatus,
  type AgentMachineTurnover,
  AgentMachinesInput,
  AgentMachinesResult,
  WsRpcGroup,
} from "@cp/contracts";
import * as Schema from "effect/Schema";

import { agentMachinesRpcResult } from "./rpc.ts";

const request = Schema.fromJsonString(AgentMachinesInput);
const response = Schema.fromJsonString(AgentMachinesResult);
const check = { action: "check" } as const;
const current = { ...check, supportsPendingTurnover: true };

it("registers the Activity request and response codecs together", () => {
  const rpc = WsRpcGroup.requests.get("server.agentMachines");
  expect(rpc?.payloadSchema).toBe(AgentMachinesInput);
  expect(rpc?.successSchema).toBe(AgentMachinesResult);
});

const completedAt = "2026-12-01T09:00:00Z";
const reportedAt = "2026-12-01T09:05:00Z";
const waiting = {
  projectId: "project",
  assignmentId: "assignment",
  phaseId: "verify",
  attempt: 1,
  owner: "worker",
  state: "waiting",
  reason: "capacity",
  duplicateReceipts: 0,
  delayedReceipts: 0,
} as const;
const completed = { ...waiting, phaseId: "compile", completedAt };
const released = { ...waiting, phaseId: "test", state: "released" } as const;
const pending: readonly AgentMachineTurnover[] = [
  waiting,
  released,
  { ...released, phaseId: "publish", releasedAt: reportedAt },
  { ...released, phaseId: "cleanup", completedAt },
];

const status = {
  id: "target",
  status: "connected",
  matchedProjectCount: 1,
  projectCount: 2,
} as const;
const activity = { reportedAt, agents: [], availableBytes: 1024 };
const machine = (turnover: readonly AgentMachineTurnover[]): AgentMachineStatus => ({
  ...status,
  activity: { ...activity, turnover },
});
const sibling = { ...machine([completed]), id: "sibling" };

function roundTrip(input: AgentMachinesInput, result: AgentMachinesResult) {
  const decoded = Schema.decodeUnknownSync(request)(Schema.encodeSync(request)(input));
  const wire = Schema.encodeSync(response)(agentMachinesRpcResult(decoded, result));
  return Schema.decodeUnknownSync(response)(wire);
}

it("keeps completed rows and siblings for legacy readers in either order", () => {
  const started = { ...completed, phaseId: "build", state: "started" } as const;
  for (const reverse of [false, true]) {
    const pair = (target: AgentMachineStatus) => ({
      machines: reverse ? [sibling, target] : [target, sibling],
    });
    const result = pair(machine([completed, ...pending, started]));
    const expected = pair(machine([completed, started]));
    expect(roundTrip(check, result)).toStrictEqual(expected);
    expect(roundTrip({ ...check, supportsPendingTurnover: false }, result)).toStrictEqual(expected);
    expect(roundTrip(current, result)).toStrictEqual(
      pair(machine([completed, ...pending, started])),
    );
  }
});

it("preserves pending observations without inferring release or completion times", () => {
  const result = { machines: [machine(pending)] };
  expect(roundTrip(current, result)).toStrictEqual(result);
  expect(roundTrip(check, result)).toStrictEqual({ machines: [machine([])] });
});

it("distinguishes absent activity, omitted turnover, and empty reports", () => {
  for (const machines of [[], [status], [{ ...status, activity }], [machine([])]]) {
    for (const input of [check, current]) {
      expect(roundTrip(input, { machines })).toStrictEqual({ machines });
    }
  }
});
