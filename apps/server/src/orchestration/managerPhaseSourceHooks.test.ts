import { assert, it } from "@effect/vitest";
import {
  OrchestrationEvent,
  ProviderRuntimeEvent,
  MessageId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { resultPhaseOptions } from "./AgentCompletionReactor.ts";
import { makeLivePhaseRequests } from "./Layers/ProviderRuntimeIngestion.ts";
import { rememberPhaseRequest } from "./managerPhaseDelivery.ts";

const at = "2026-12-16T12:00:00.000Z";
const threadId = ThreadId.make("worker");
const messageId = MessageId.make("request");
const turn = TurnId.make("turn");
const base = {
  aggregateKind: "thread",
  aggregateId: threadId,
  sequence: 1,
  eventId: "event",
  commandId: "request",
  occurredAt: at,
  causationEventId: null,
  correlationId: null,
  metadata: {},
};
const decode = Schema.decodeUnknownSync(OrchestrationEvent);
const decodeProvider = Schema.decodeUnknownSync(ProviderRuntimeEvent);
function request() {
  const value = decode({
    ...base,
    type: "thread.turn-start-requested",
    payload: { threadId, messageId, createdAt: at },
  });
  if (value.type !== "thread.turn-start-requested") throw new Error("invalid request");
  return value;
}
function provider(start: boolean) {
  const event = decodeProvider({
    type: start ? "turn.started" : "turn.completed",
    threadId,
    eventId: start ? "start" : "end",
    provider: "codex",
    turnId: turn,
    createdAt: at,
    payload: start ? {} : { state: "completed" },
  });
  if (event.type !== "turn.started" && event.type !== "turn.completed")
    throw new Error("invalid provider event");
  return event;
}

it("binds only the original request and matching native turn once", () => {
  const hooks = makeLivePhaseRequests();
  const original = request();
  rememberPhaseRequest(original);
  const start = provider(true);
  const end = provider(false);
  hooks.request({ ...original });
  assert.isUndefined(hooks.delivery(start, messageId, turn));
  hooks.request(original);
  assert.isUndefined(hooks.delivery(start, MessageId.make("other"), turn));
  assert.isUndefined(hooks.delivery(start, messageId, TurnId.make("other")));
  assert.strictEqual(hooks.delivery(start, messageId, turn)?.metadata.phaseDelivery, start);
  assert.isUndefined(hooks.delivery(start, messageId, turn));
  assert.isUndefined(hooks.delivery(end, undefined, TurnId.make("other")));
  assert.strictEqual(hooks.delivery(end, undefined, turn)?.metadata.phaseDelivery, end);
  assert.isUndefined(hooks.delivery(end, undefined, turn));
});

it("clears a stopped request before its late completion", () => {
  const hooks = makeLivePhaseRequests();
  const original = request();
  rememberPhaseRequest(original);
  hooks.request(original);
  assert.isDefined(hooks.delivery(provider(true), messageId, turn));
  hooks.clear(threadId);
  assert.isUndefined(hooks.delivery(provider(false), undefined, turn));
});

it("drops superseded and imported requests", () => {
  const hooks = makeLivePhaseRequests();
  const original = request();
  rememberPhaseRequest(original);
  hooks.request(original);
  assert.isDefined(hooks.delivery(provider(true), messageId, turn));
  const imported = { ...original, metadata: { historyImport: true } } as const;
  rememberPhaseRequest(imported);
  hooks.request(imported);
  assert.isUndefined(hooks.delivery(provider(false), undefined, turn));
  assert.isUndefined(hooks.delivery(provider(true), messageId, turn));
});

it.effect("only forwards the exact live terminal for a uniquely matching result", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_turns(thread_id TEXT,pending_message_id TEXT,turn_id TEXT, state TEXT,completed_at TEXT)`;
    yield* sql`INSERT INTO projection_turns VALUES (${threadId},${messageId},${turn},'completed',${at})`;
    const event = decode({
      ...base,
      type: "thread.session-set",
      commandId: "provider:end:thread-session-set:uuid",
      payload: {
        threadId,
        session: {
          threadId,
          status: "ready",
          activeTurnId: null,
          providerName: "codex",
          lastError: null,
          updatedAt: at,
        },
      },
    });
    if (event.type !== "thread.session-set") throw new Error("invalid session");
    const owed = {
      agentThreadId: threadId,
      requestId: messageId,
      replyTo: ThreadId.make("manager"),
      replyPath: null,
    };
    assert.isUndefined(yield* resultPhaseOptions(sql, [], owed));
    assert.isUndefined(
      yield* resultPhaseOptions(sql, [{ ...event, metadata: { historyImport: true } }], owed),
    );
    assert.isUndefined(
      yield* resultPhaseOptions(sql, [event], { ...owed, requestId: MessageId.make("other") }),
    );
    assert.isUndefined(yield* resultPhaseOptions(sql, [event, event], owed));
    assert.strictEqual(
      (yield* resultPhaseOptions(sql, [event], owed))?.metadata.phaseDelivery,
      event,
    );
    yield* sql`INSERT INTO projection_turns VALUES (${threadId},'another','other','completed',${at})`;
    assert.isUndefined(yield* resultPhaseOptions(sql, [event], owed));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
