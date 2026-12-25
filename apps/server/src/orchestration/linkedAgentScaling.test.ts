// @effect-diagnostics preferSchemaOverJson:off - seeds one JSON column with synthetic rows.
/**
 * The coordinator machine's one main thread does this bookkeeping for every event, so
 * its cost has to follow what changed, never how many linked agents exist.
 */
import { CommandId, ThreadId } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { TestClock } from "effect/testing";

import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import { makeRecord, MemoryRemoteAgentStore } from "../agentMachines/testFixtures.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentCompletionReactor } from "./AgentCompletionReactor.ts";
import * as fixture from "./interruptedRecoveryFixture.ts";
import { layer as quietLayer, QuietThreadReactor } from "./QuietThreadReactor.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

/** Statements that may differ between the two sizes, for paging and rounding. */
const TOLERANCE = 5;
const AGENTS_PER_ROW = 25;

const makeCounter = () => {
  const counter = { statements: 0, refreshes: 0 };
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (options.name === "sql.execute") counter.statements += 1;
      if (options.name === "quiet.refresh") {
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          counter.refreshes += 1;
        };
      }
      return span;
    },
  });
  return { counter, tracer };
};

const measure = (linkedAgents: number) => {
  const { counter, tracer } = makeCounter();
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(fixture.NOW));
    yield* fixture.fixture("substantive reply");
    const sql = yield* SqlClient.SqlClient;
    const store = yield* RemoteAgentStore;
    const engine = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;

    const ids = Array.from({ length: linkedAgents }, (_, index) =>
      ThreadId.make(`linked-${index}`),
    );
    for (const threadId of ids) {
      yield* store.put(
        makeRecord({
          threadId,
          homeProjectId: fixture.PROJECT,
          creatorThreadId: fixture.COORDINATOR,
        }),
      );
    }
    const statuses = Array.from(
      { length: Math.ceil(linkedAgents / AGENTS_PER_ROW) },
      (_, index) => ({
        id: `row-${index}`,
        title: `Row ${index}`,
        state: "working",
        kind: "in-progress",
        summary: "Working",
        updatedAt: fixture.NOW,
        agents: ids.slice(index * AGENTS_PER_ROW, (index + 1) * AGENTS_PER_ROW),
      }),
    );
    yield* sql`UPDATE projection_projects
      SET assistant_json = json_set(assistant_json, '$.statuses', json(${JSON.stringify(statuses)}))
      WHERE project_id = ${fixture.PROJECT}`;

    const statementsFor = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = counter.statements;
        yield* work;
        return counter.statements - before;
      });
    // Move the clock only as far as a refresh needs, never to the reactor's own timers.
    const awaitRefresh = (count: number) =>
      Effect.gen(function* () {
        for (let step = 0; step < 100 && counter.refreshes < count; step += 1)
          yield* TestClock.adjust("50 millis");
        expect(counter.refreshes).toBeGreaterThanOrEqual(count);
      });

    // The first read may build an index. Every later one has to be cheap.
    const [warm] = yield* snapshots.getProjectShells();
    expect(warm?.assistant?.statuses?.flatMap((row) => row.remoteAgents ?? [])).toHaveLength(
      linkedAgents,
    );
    const shellRead = yield* statementsFor(snapshots.getProjectShells());

    const launch = yield* QuietThreadReactor;
    yield* launch;
    yield* awaitRefresh(1);
    const refreshes = counter.refreshes;
    const event = yield* statementsFor(
      engine
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-worker"),
          threadId: fixture.worker,
        })
        .pipe(Effect.andThen(awaitRefresh(refreshes + 1))),
    );
    return { shellRead, event };
  }).pipe(
    Effect.provide(quietLayer),
    Effect.provideService(AgentCompletionReactor, {
      start: () => Effect.void,
      drain: Effect.void,
      enqueueProject: () => Effect.void,
    }),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        // The projection reads linked agents only when the store exists as it is built.
        fixture.EngineLayer.pipe(Layer.provideMerge(MemoryRemoteAgentStore)),
        ServerSettings.layerTest(),
      ),
    ),
    Effect.provideService(Tracer.Tracer, tracer),
  );
};

it.effect("runs about as many statements per event for 1,000 linked agents as for 50", () =>
  Effect.gen(function* () {
    const few = yield* measure(50);
    const many = yield* measure(1_000);
    expect(few.event).toBeGreaterThan(0);
    expect
      .soft(many.shellRead, `project shell read: ${few.shellRead} statements with 50 agents`)
      .toBeLessThanOrEqual(few.shellRead + TOLERANCE);
    expect
      .soft(many.event, `one event: ${few.event} statements with 50 agents`)
      .toBeLessThanOrEqual(few.event + TOLERANCE);
  }),
);
