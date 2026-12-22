import { TestClock } from "effect/testing";
import * as Deadline from "./StatusDeadlineReactor.ts";
import { makeQuietChecks } from "./QuietThreadReactor.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CommandId, MessageId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import {
  RemoteAgentsLocalOnly,
  MemoryRemoteAgentStore,
  pressuredHost,
  roomyHost,
} from "../agentMachines/testFixtures.ts";
import { agentPushId, agentStopId, resumeAssignment } from "./agentProtocol.ts";
import { recoveryPrefix as handoffPrefix } from "./handoffRecovery.ts";
import { recoverInterruptedAssignment } from "./Services/OrchestrationEngine.ts";
import {
  fixture,
  EngineLayer,
  host,
  worker,
  turn,
  ids,
  recoveryId,
  COORDINATOR,
  NOW,
} from "./interruptedRecoveryFixture.ts";

it.effect("admits only one wake and keeps the original return route without a sender", () =>
  Effect.gen(function* () {
    const { claim, row, engine, sql } = yield* fixture();
    yield* recoverInterruptedAssignment(engine, { ...row, revision: 0 }, turn, NOW).pipe(
      Effect.flip,
    );
    yield* recoverInterruptedAssignment(engine, row, "older", NOW).pipe(Effect.flip);
    yield* host.set(pressuredHost);
    yield* claim.pipe(Effect.flip);
    yield* host.set(roomyHost);
    const outcomes = yield* Effect.all([Effect.option(claim), Effect.option(claim)], {
      concurrency: 2,
    });
    expect(outcomes.filter((o) => o._tag === "Some")).toHaveLength(1);
    expect(
      yield* sql`SELECT text,json_extract(source_json,'$.threadId') AS sender,
      json_extract(source_json,'$.replyTo') AS owner FROM projection_thread_messages
      WHERE thread_id=${worker} AND message_id=${recoveryId}`,
    ).toEqual([{ text: resumeAssignment, sender: null, owner: COORDINATOR }]);
    expect(
      yield* sql`SELECT 1 FROM orchestration_events WHERE command_id=${recoveryId}
      AND event_type='thread.turn-start-requested'`,
    ).toHaveLength(1);
  }).pipe(Effect.provide(EngineLayer)),
);

for (const scenario of ["human Stop", "unverified interruption", "substantive reply"] as const) {
  it.effect("does not resume after " + scenario, () =>
    Effect.gen(function* () {
      const { claim } = yield* fixture(scenario);
      yield* claim.pipe(Effect.flip);
    }).pipe(Effect.provide(EngineLayer)),
  );
}
for (const change of [
  "Stop",
  "result",
  "approval",
  "run",
  "queue",
  "receipt",
  "manager",
  "uncertain",
] as const) {
  it.effect("defers a wake when admission races a new " + change, () =>
    Effect.gen(function* () {
      const { claim, sql } = yield* fixture();
      const gate = yield* host.hold();
      const pending = yield* claim.pipe(Effect.option, Effect.forkChild);
      yield* Effect.promise(() => gate.reached);
      yield* Effect.gen(function* () {
        if (change === "result") {
          yield* sql`UPDATE projection_turns SET assistant_message_id='late' WHERE thread_id=${worker}`;
        } else if (change === "manager") {
          yield* sql`UPDATE projection_thread_sessions SET status='running',active_turn_id='acting' WHERE thread_id=${COORDINATOR}`;
        } else if (change === "uncertain") {
          yield* sql`UPDATE orchestration_command_receipts SET status='rejected' WHERE command_id=${agentPushId(worker, ids.messageId)}`;
        } else if (change === "Stop") {
          const id = agentStopId(COORDINATOR, worker, ids.messageId);
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
            VALUES (${id},'thread',${worker},${NOW},1,'accepted')`;
        } else if (change === "approval") {
          yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id=${worker}`;
        } else if (change === "run") {
          yield* sql`UPDATE projection_thread_sessions SET status='running',active_turn_id='new'
            WHERE thread_id=${worker}`;
        } else if (change === "queue") {
          yield* sql`INSERT INTO projection_turns
            (thread_id,pending_message_id,state,requested_at,checkpoint_files_json)
            VALUES (${worker},'another','pending',${NOW},'[]')`;
        } else {
          yield* sql`UPDATE projection_thread_activities SET payload_json=json_set(payload_json,'$.revision',1)
            WHERE kind='agent.assignment.receipt'`;
        }
      }).pipe(Effect.ensuring(Effect.sync(gate.release)));
      expect((yield* Fiber.join(pending))._tag).toBe("None");
      expect(
        yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id=${recoveryId}`,
      ).toHaveLength(0);
    }).pipe(Effect.provide(EngineLayer)),
  );
}

for (const scenario of [
  "provider",
  "human Stop",
  "substantive reply",
  "unverified interruption",
  "later instruction",
] as const) {
  it.effect("coordinates deadline sweeps and five-minute recovery for " + scenario, () =>
    Effect.gen(function* () {
      const now = Date.parse(NOW);
      yield* TestClock.setTime(now);
      const deadline = yield* Deadline.make;
      const { sql, engine } = yield* fixture(
        scenario === "later instruction" ? "provider" : scenario,
        scenario === "provider" ? deadline.sweep : Effect.void,
      );
      if (scenario === "later instruction")
        yield* engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("new-instruction"),
          threadId: COORDINATOR,
          message: {
            messageId: MessageId.make("new-instruction"),
            text: "Pause for my review",
            attachments: [],
          },
          createdAt: NOW,
        });
      const check = yield* makeQuietChecks;
      const starts = sql`SELECT 1 FROM orchestration_events WHERE command_id=${recoveryId}
      AND event_type='thread.turn-start-requested'`;
      const reviews = sql`SELECT 1 FROM projection_thread_messages WHERE thread_id=${COORDINATOR}
      AND message_id LIKE ${handoffPrefix + "%"}`;
      yield* deadline.sweep;
      yield* check(now + 299999, []);
      expect(yield* starts).toHaveLength(0);
      yield* check(now + 300000, []);
      expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
      yield* deadline.sweep;
      // A fresh deadline reactor has no in-memory deduplication history.
      yield* (yield* Deadline.make).sweep;
      const restarted = yield* makeQuietChecks;
      yield* restarted(now + 600000, []);
      expect(yield* starts).toHaveLength(scenario === "provider" ? 1 : 0);
      expect(yield* reviews).toHaveLength(
        scenario === "substantive reply" || scenario === "unverified interruption" ? 1 : 0,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProjectionProjectRepositoryLive.pipe(
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(RemoteAgentsLocalOnly),
          Layer.provideMerge(EngineLayer),
          Layer.provideMerge(MemoryRemoteAgentStore),
        ),
      ),
    ),
  );
}
