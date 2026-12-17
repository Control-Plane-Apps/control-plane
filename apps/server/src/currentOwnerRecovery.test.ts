import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { openBacklog } from "./approvedBacklog.ts";
import { makeScheduleEngineLayer, makeScheduleFixture } from "./schedules/schedules.testFixtures.ts";

it.effect("restart selects the promoted coordinator's work only when given the current owner", () =>
  Effect.gen(function* () {
    const fixture = yield* makeScheduleFixture;
    const projectId = ProjectId.make("owner-recovery");
    const original = ThreadId.make("original");
    const replacement = ThreadId.make("replacement");
    yield* fixture.createProject(projectId, original, "Recovery");
    yield* fixture.createThread(projectId, replacement, "Replacement");
    const before = (yield* fixture.assistantOf(projectId))?.coordinatorThreadId;
    assert.strictEqual(before, original);

    const fs = yield* FileSystem.FileSystem;
    const path = (yield* fs.makeTempDirectoryScoped()) + "/backlog.sqlite";
    let queue = openBacklog(path);
    yield* Effect.addFinalizer(() => Effect.sync(() => queue.close()));
    const waiting = { projectId, assignmentId: "review", phaseId: "verify" };
    const independent = { ...waiting, assignmentId: "audit" };
    const item = { dependencies: [], action: "Check fixture", stopCondition: "Invalid fixture" };
    queue.add({ ...waiting, ...item, owner: original });
    queue.approve(waiting, "allow-review");
    const gates = { projectId, owner: original, available: false, hold: null };
    assert.isNull(queue.claim(gates));
    const pending = queue.list();

    yield* fixture.dispatch({
      type: "project.meta.update",
      commandId: CommandId.make("promote-replacement"),
      projectId,
      assistant: { coordinatorThreadId: replacement },
    });
    const current = (yield* fixture.assistantOf(projectId))?.coordinatorThreadId;
    assert.strictEqual(current, replacement);
    assert.ok(current);
    assert.deepStrictEqual(queue.list(), pending);
    queue.add({ ...independent, ...item, owner: current });
    queue.approve(independent, "allow-audit");
    queue.close();
    queue = openBacklog(path);

    // The fixture supplies the projected owner. The offline queue has no Project lookup.
    const ready = { ...gates, owner: current, available: true };
    const claim = queue.reconsider([{ kind: "restart", projectId }], ready);
    assert.isNotNull(claim);
    assert.strictEqual(claim.assignmentId, independent.assignmentId);
    assert.strictEqual(claim.decisionId, "allow-audit");
    assert.deepStrictEqual(claim.receipts, []);
    queue.receipt(claim, current, "started", "audit running");
    queue.close();
    queue = openBacklog(path);
    assert.isNull(queue.claim(ready));
    const [review, audit] = queue.list();
    assert.deepStrictEqual(review, pending[0]);
    assert.strictEqual(audit?.status, "started");
    assert.strictEqual(audit?.receipts.length, 1);

    // A stale caller still matches the original durable assignment.
    const stale = queue.claim({ ...gates, available: true });
    assert.isNotNull(stale);
    assert.strictEqual(stale.assignmentId, waiting.assignmentId);
    assert.strictEqual(stale.owner, original);
    assert.strictEqual(stale.decisionId, "allow-review");
    assert.deepStrictEqual(stale.receipts, []);
  }).pipe(Effect.scoped, Effect.provide(makeScheduleEngineLayer("t3-owner-recovery-"))),
);
