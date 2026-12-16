import type { OrchestrationEvent } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";

const isFailure = Schema.is(Schema.Struct({ requestId: Schema.String }));
const amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const resources = Schema.Struct({ bytes: amount, millicores: amount });
// Published atomically by the host owner. Available resources already exclude
// resident use and other schedulers' commitments. Credit only explicitly
// attributed portions of this server's outstanding claims.
const publication = Schema.fromJsonString(
  Schema.Struct({
    environmentId: Schema.String,
    sampledAt: amount,
    expiresAt: amount,
    state: Schema.Literals(["admit", "hold", "unsafe", "drain"]),
    available: resources,
    projects: Schema.Record(Schema.String, resources),
    accounted: Schema.Record(
      Schema.String,
      Schema.Struct({ ...resources.fields, requestId: Schema.NonEmptyString }),
    ),
  }),
);
const decode = Schema.decodeUnknownEffect(publication);
type Claim = { thread_id: string; request_id: string; peak_bytes: number; peak_millicores: number };
export type Offer = { environmentId: string; expiresAt: number; headroom: number };
type Decision = { reason: string } | { offer: Offer; peak: typeof resources.Type };

export function evaluateCapacity(
  sample: typeof publication.Type,
  environmentId: string,
  projectId: string,
  now: number,
  claims: readonly Claim[],
): Decision {
  if (sample.environmentId !== environmentId) return { reason: "wrong capacity controller" };
  if (
    sample.sampledAt > now ||
    sample.expiresAt <= now ||
    sample.expiresAt - sample.sampledAt > 15000
  )
    return { reason: "stale capacity decision" };
  if (sample.state !== "admit") return { reason: "capacity controller: " + sample.state };
  const peak = Object.hasOwn(sample.projects, projectId) ? sample.projects[projectId] : undefined;
  if (!peak?.bytes || !peak.millicores) return { reason: "no approved Project demand" };
  let { bytes, millicores } = sample.available;
  for (const claim of claims) {
    const entry = sample.accounted[claim.thread_id];
    const credit = entry?.requestId === claim.request_id ? entry : undefined;
    bytes -= Math.max(0, claim.peak_bytes - (credit?.bytes ?? 0));
    millicores -= Math.max(0, claim.peak_millicores - (credit?.millicores ?? 0));
  }
  if (bytes < peak.bytes) return { reason: "insufficient memory after pending demand" };
  if (millicores < peak.millicores) return { reason: "insufficient CPU after pending demand" };
  return {
    peak,
    offer: {
      environmentId,
      expiresAt: sample.expiresAt,
      headroom: Math.min(bytes / peak.bytes, millicores / peak.millicores),
    },
  };
}

export const makeAdmission = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join((yield* ServerConfig).stateDir, "agent-capacity.json");
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;

  const inspect = (projectId: string) =>
    Effect.gen(function* () {
      const info = yield* fs.stat(file);
      if (info.type !== "File" || info.size > 1048576n)
        return { reason: "invalid capacity publication" } as const;
      const sample = yield* fs.readFileString(file).pipe(Effect.flatMap(decode));
      const claims =
        yield* sql<Claim>`SELECT thread_id, request_id, peak_bytes, peak_millicores FROM agent_admission`;
      return evaluateCapacity(
        sample,
        environmentId,
        projectId,
        yield* Clock.currentTimeMillis,
        claims,
      );
    }).pipe(
      Effect.timeout("1 second"),
      Effect.orElseSucceed((): Decision => ({ reason: "capacity controller unavailable" })),
    );

  // The engine calls this inside the same write transaction as the turn and
  // its receipt. A rollback releases the claim. Receipt replay skips it.
  const reserve = (projectId: string, threadId: string, requestId: string) =>
    Effect.gen(function* () {
      const decision = yield* inspect(projectId);
      if ("reason" in decision) return decision.reason;
      yield* sql`INSERT INTO agent_admission (thread_id, request_id, peak_bytes, peak_millicores)
      VALUES (${threadId}, ${requestId}, ${decision.peak.bytes}, ${decision.peak.millicores})`;
      return null;
    });

  const reconcile = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      if (event.type === "thread.session-set") {
        const status = event.payload.session.status;
        if (status === "running") {
          yield* sql`UPDATE agent_admission SET running = 1 WHERE thread_id = ${event.aggregateId}`;
          return;
        }
        if (status === "starting") return;
        // Provider setup can publish ready before it adopts the first turn.
        if (status === "ready" || status === "idle") {
          yield* sql`DELETE FROM agent_admission WHERE thread_id = ${event.aggregateId} AND running = 1`;
          return;
        }
      } else if (event.type === "thread.activity-appended") {
        const { kind, payload } = event.payload.activity;
        if (kind === "provider.turn.start.failed" && isFailure(payload))
          yield* sql`DELETE FROM agent_admission WHERE thread_id = ${event.aggregateId}
            AND request_id = ${payload.requestId}`;
        return;
      } else if (event.type !== "thread.deleted" && event.type !== "thread.archived") return;
      yield* sql`DELETE FROM agent_admission WHERE thread_id = ${event.aggregateId}`;
    });
  return { inspect, reserve, reconcile };
});

export class AgentAdmission extends Context.Service<
  AgentAdmission,
  Effect.Success<typeof makeAdmission>
>()("t3/AgentAdmission") {}
export const admissionLayer = Layer.effect(AgentAdmission, makeAdmission);
export const inspectAdmission = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(AgentAdmission);
  return (projectId: string) =>
    Option.isSome(service)
      ? service.value.inspect(projectId)
      : Effect.succeed<Decision>({ reason: "capacity controller unavailable" });
});
