import { HostProcessEnvironment, HostProcessPlatform } from "@cp/shared/hostProcess";
import { AgentExecutionCapabilities, AgentWorkloadEstimate } from "@cp/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { readOfferLoad } from "./offerLoad.ts";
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
  /** Damped load readings for ranking. Optional: older peers omit it and rank on memory alone. */
  load?: OfferLoad;
};
/**
 * Smoothed ranking readings. On Linux `cpuBusy` is the CPU busy share and
 * `ioSome` the I/O wait percent from /proc/stat; on a Mac `cpuBusy` is the 5
 * minute load average per core. `headroomGiB` is smoothed spare memory,
 * `diskFreeGiB` free space under the Control Plane home. Each field may be missing; a
 * missing field counts as neutral.
 */
export type OfferLoad = {
  cpuBusy?: number;
  ioSome?: number;
  diskFreeGiB?: number;
  headroomGiB?: number;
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

/** Tests replace the load reading. */
export const OfferLoadReader = Context.Reference<
  ((platform: NodeJS.Platform) => Promise<OfferLoad>) | undefined
>("cp/agentMachines/OfferLoadReader", { defaultValue: () => undefined });

/** Tests replace the host reading. */
export const HostMemoryReader = Context.Reference<
  ((platform: NodeJS.Platform) => Promise<HostMemory>) | undefined
>("cp/agentMachines/HostMemoryReader", { defaultValue: () => undefined });

export const makeAdmission = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const platform = yield* HostProcessPlatform;
  const env = yield* HostProcessEnvironment;
  const read = (yield* HostMemoryReader) ?? readHostMemory;
  const readLoad = (yield* OfferLoadReader) ?? readOfferLoad;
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

  /**
   * Live check of this machine. Only real-time consumption decides: a supplied
   * or recorded workload estimate is kept for older peers but never read here.
   * Never fails: problems launch anyway.
   */
  const check = () =>
    Effect.gen(function* () {
      const { label } = yield* environment.getDescriptor;
      return yield* launchCheck({ label, env, read: () => read(platform) });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Agent launch check unavailable, launching anyway", { cause }).pipe(
          Effect.as<LaunchDecision>({ ok: true }),
        ),
      ),
    );

  /** Placement and readiness: can this machine take an agent right now? */
  const inspect = (_projectId: string): Effect.Effect<Decision> =>
    Effect.gen(function* () {
      const decision = yield* check();
      if (!decision.ok) return { reason: decision.reason } satisfies Decision;
      const { label } = yield* environment.getDescriptor;
      // Ranking only. A failed reading leaves the offer as older peers send it.
      const load = yield* Effect.tryPromise(() => readLoad(platform)).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Placement load reading unavailable", { cause }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      return {
        offer: {
          ...(load === undefined ? {} : { load }),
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
   * refusal, or null to launch. `measured` means the caller already took this
   * launch's one capacity reading under the admitted launch lock: only the
   * role is verified again.
   */
  const launch = (threadId: string, measured = false) =>
    Effect.gen(function* () {
      const stored = yield* creation(threadId).pipe(Effect.result);
      if (stored._tag === "Failure") return "Could not verify the original agent role.";
      if (measured) return null;
      const decision = yield* check();
      return decision.ok ? null : decision.reason;
    });

  return {
    environmentId,
    inspect,
    launch,
    creationRole: (threadId: string) => creation(threadId).pipe(Effect.map((r) => r.role)),
    /** Forwarded unchanged to linked machines on 0.0.135 and earlier. Never used for capacity here. */
    creationEstimate: (threadId: string) => creation(threadId).pipe(Effect.map((r) => r.estimate)),
  };
});

export class AgentAdmission extends Context.Service<
  AgentAdmission,
  Effect.Success<typeof makeAdmission>
>()("cp/agentMachines/admission/AgentAdmission") {}
export const admissionLayer = Layer.effect(AgentAdmission, makeAdmission);
export const inspectAdmission = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(AgentAdmission);
  return (projectId: string): Effect.Effect<Decision> =>
    Option.isSome(service)
      ? service.value.inspect(projectId)
      : Effect.succeed({ reason: "capacity controller unavailable" });
});
