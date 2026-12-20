import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { AgentExecutionCapabilities, AgentWorkloadEstimate } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";
import { workloadHistory } from "./linuxGrowth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import {
  executionFor,
  launchCheck,
  machineKind,
  readHostMemory,
  type HostMemory,
  type LaunchDecision,
} from "./launchCheck.ts";

class ConflictingAgentRoles extends Data.TaggedError("ConflictingAgentRoles")<{
  message: string;
}> {}

/**
 * What a destination tells a placing home. `headroom` is spare memory in GiB
 * beyond the cushion. `expiresAt` stays for peers on 0.0.128 and earlier, which require it.
 */
export type Offer = {
  environmentId: string;
  expiresAt: number;
  headroom: number;
  machine?: string;
  execution?: AgentExecutionCapabilities;
  managerCapable?: boolean;
};
type ExecutionRole = "manager" | "worker" | "standing";
export type Decision = { reason: string } | { offer: Offer };

const decodeCreationMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      remoteManager: Schema.optionalKey(
        Schema.Struct({
          machineId: Schema.NonEmptyString,
          projectId: Schema.NonEmptyString,
          creatorThreadId: Schema.NonEmptyString,
        }),
      ),
      agentExecutionRole: Schema.optionalKey(Schema.Literals(["manager", "standing", "worker"])),
      agentEstimate: Schema.optionalKey(AgentWorkloadEstimate),
    }),
  ),
);

/** Tests replace the host reading. */
export const HostMemoryReader = Context.Reference<
  ((platform: NodeJS.Platform) => Promise<HostMemory>) | undefined
>("t3/agentMachines/HostMemoryReader", { defaultValue: () => undefined });

export const makeAdmission = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const platform = yield* HostProcessPlatform;
  const env = yield* HostProcessEnvironment;
  const read = (yield* HostMemoryReader) ?? readHostMemory;
  const kind = yield* Effect.promise(() => machineKind(platform));
  const execution = executionFor(kind);

  // Read the original creation, including its metadata, never the import envelope.
  const originalCreation = (threadId: string | Fragment) => sql<{ original: string }>`
      SELECT CASE WHEN event_type = 'thread.history-restored'
                  THEN coalesce(json_extract(payload_json, '$.event.metadata'), '{}')
                  ELSE metadata_json
             END AS original
      FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
        AND (event_type = 'thread.created' OR (event_type = 'thread.history-restored'
          AND json_extract(payload_json, '$.event.type') = 'thread.created'))
      ORDER BY sequence DESC LIMIT 1
    `;
  const creation = Effect.fnUntraced(function* (threadId: string) {
    const [row] = yield* originalCreation(threadId);
    if (!row) return { role: undefined, estimate: undefined };
    const metadata = yield* decodeCreationMetadata(row.original);
    const accounting = metadata.agentExecutionRole;
    if (metadata.remoteManager && accounting !== undefined && accounting !== "manager")
      return yield* new ConflictingAgentRoles({ message: "Conflicting agent creation roles." });
    const role: ExecutionRole | undefined = metadata.remoteManager ? "manager" : accounting;
    return { role, estimate: metadata.agentEstimate };
  });

  /** Live check of this machine. Never fails: problems launch anyway. */
  const check = (estimate?: AgentWorkloadEstimate) =>
    Effect.gen(function* () {
      const { label } = yield* environment.getDescriptor;
      return yield* launchCheck({
        label,
        env,
        read: () => read(platform),
        ...(platform === "linux"
          ? { estimateBytes: workloadHistory.estimate(estimate) }
          : estimate
            ? { estimateBytes: estimate.bytes }
            : {}),
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Agent launch check unavailable, launching anyway", { cause }).pipe(
          Effect.as<LaunchDecision>({ ok: true }),
        ),
      ),
    );

  /** Placement and readiness: can this machine take an agent right now? */
  const inspect = (_projectId: string, estimate?: AgentWorkloadEstimate): Effect.Effect<Decision> =>
    Effect.gen(function* () {
      const decision = yield* check(estimate);
      if (!decision.ok) return { reason: decision.reason } satisfies Decision;
      const { label } = yield* environment.getDescriptor;
      return {
        offer: {
          environmentId,
          machine: label,
          execution,
          managerCapable: execution.manager,
          expiresAt: (yield* Clock.currentTimeMillis) + 10_000,
          headroom: (decision.spareBytes ?? 0) / 1024 ** 3,
        },
      } satisfies Decision;
    });

  /**
   * Final check when a turn that starts agent work commits. Returns the
   * refusal, or null to launch. The workload estimate is the approved phase,
   * then the one recorded at creation, then the one sent with this start.
   */
  const launch = (
    threadId: string,
    estimate?: AgentWorkloadEstimate,
    phase?: AgentWorkloadEstimate,
  ) =>
    Effect.gen(function* () {
      const stored = yield* creation(threadId).pipe(Effect.result);
      if (stored._tag === "Failure") return "Could not verify the original agent role.";
      const decision = yield* check(phase ?? stored.success.estimate ?? estimate);
      return decision.ok ? null : decision.reason;
    });

  return {
    environmentId,
    inspect,
    launch,
    creationRole: (threadId: string) => creation(threadId).pipe(Effect.map((r) => r.role)),
    creationEstimate: (threadId: string) => creation(threadId).pipe(Effect.map((r) => r.estimate)),
  };
});

export class AgentAdmission extends Context.Service<
  AgentAdmission,
  Effect.Success<typeof makeAdmission>
>()("t3/agentMachines/admission/AgentAdmission") {}
export const admissionLayer = Layer.effect(AgentAdmission, makeAdmission);
export const inspectAdmission = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(AgentAdmission);
  return (projectId: string, estimate?: AgentWorkloadEstimate): Effect.Effect<Decision> =>
    Option.isSome(service)
      ? service.value.inspect(projectId, estimate)
      : Effect.succeed({ reason: "capacity controller unavailable" });
});
