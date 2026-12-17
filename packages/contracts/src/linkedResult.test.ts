import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { MessageId, ProjectId, ThreadId, TurnId } from "./baseSchemas.ts";
import { OrchestrationAgentMessageSource } from "./orchestration.ts";

const source = {
  kind: "agent",
  threadId: ThreadId.make("worker"),
  linkedResult: {
    machineId: "machine",
    projectId: ProjectId.make("project"),
    requestId: MessageId.make("request"),
    turnId: TurnId.make("turn"),
    recipient: ThreadId.make("manager"),
  },
} satisfies OrchestrationAgentMessageSource;

const wire = Schema.fromJsonString(OrchestrationAgentMessageSource);
const decode = Schema.decodeUnknownSync(wire);
const encode = Schema.encodeSync(wire);

it("round-trips the exact linked worker creation timestamp", () => {
  const linkedResult = { ...source.linkedResult, peerCreatedAt: "2026-12-16T17:42:03.123Z" };
  const decoded = decode(JSON.stringify({ ...source, linkedResult }));
  assert.deepStrictEqual(decode(encode(decoded)).linkedResult, linkedResult);
});

it("reads a legacy result without inventing a worker creation binding", () => {
  assert.deepStrictEqual(decode(encode(decode(JSON.stringify(source)))), source);
});

it("rejects malformed creation evidence instead of downgrading it to a legacy result", () => {
  for (const peerCreatedAt of [null, 42, false, {}, [], "", "   ", "invalid-date", "2026-12-16"]) {
    const linkedResult = { ...source.linkedResult, peerCreatedAt };
    assert.throws(() => decode(JSON.stringify({ ...source, linkedResult })));
  }
});
