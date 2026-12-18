import {
  HostProcessEnvironment,
  HostProcessHostname,
  HostProcessPlatform,
} from "@t3tools/shared/hostProcess";
import {
  AgentExecutionCapabilities,
  AgentWorkloadEstimate,
  matchesAgentEstimate,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";
import type {
  PhaseCapacityScope,
  PhaseCapacitySource,
} from "../orchestration/managerPhaseCapacity.ts";
import {
  beginInspection,
  type CheckSnapshot,
  matchesAuthority,
  readInspection,
  refusal,
} from "./admissionEvidence.ts";
import {
  AGENT_FIRST_MESSAGE_PREFIX,
  AGENT_STOP_PREFIX,
  MANAGER_PHASE_PREFIX,
} from "../orchestration/agentProtocol.ts";
import {
  CPU_SHORTAGE,
  MEMORY_SHORTAGE,
  makeAdmissionRefill,
  RefillTicket,
  CapacityMeasurement,
  isCapacityShortage,
} from "./admissionRefill.ts";
import {
  DestinationController,
  configuredController,
  initialDemand,
  providerRoot,
  type Demand,
} from "./onDemandCapacity.ts";
import { phaseReservations } from "./phaseDemand.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";

class ConflictingAgentRoles extends Data.TaggedError("ConflictingAgentRoles")<{
  message: string;
}> {}

const isFailure = Schema.is(Schema.Struct({ requestId: Schema.String }));
const amount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const resources = Schema.Struct({ bytes: amount, millicores: amount });
// Published atomically by the host owner. Available resources already exclude
// resident use and other schedulers' commitments. Credit only explicitly
// attributed portions of this server's outstanding claims.
const decisionFields = {
  environmentId: Schema.String,
  machine: Schema.optionalKey(Schema.NonEmptyString),
  execution: Schema.optionalKey(AgentExecutionCapabilities),
  boot: Schema.optionalKey(Schema.NonEmptyString),
  generation: Schema.optionalKey(Schema.NonEmptyString),
  sampledAt: amount,
  expiresAt: amount,
  state: Schema.Literals(["admit", "hold", "unsafe", "drain"]),
  available: resources,
  projects: Schema.Record(Schema.String, resources),
  accounted: Schema.Record(
    Schema.String,
    Schema.Struct({ ...resources.fields, requestId: Schema.NonEmptyString }),
  ),
};
const publication = Schema.fromJsonString(Schema.Struct(decisionFields));
const decodeDirect = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...decisionFields,
      burst: Schema.optionalKey(resources),
      issuer: Schema.optionalKey(Schema.NonEmptyString),
      boot: Schema.NonEmptyString,
      generation: Schema.NonEmptyString,
      projects: Schema.optionalKey(decisionFields.projects),
      accounted: Schema.optionalKey(decisionFields.accounted),
    }),
  ),
);
const decode = Schema.decodeUnknownEffect(publication);
type HoldGate = (db: NodeSqlite.DatabaseSync, verify: Effect.Effect<string | null>) => void;
type Claim = { thread_id: string; request_id: string; peak_bytes: number; peak_millicores: number };
export type Offer = {
  environmentId: string;
  expiresAt: number;
  headroom: number;
  resources?: { available: Demand; peak: Demand };
  machine?: string;
  execution?: AgentExecutionCapabilities;
  managerCapable?: boolean;
};
type ExecutionRole = "manager" | "worker" | "standing";
type Decision = { reason: string } | { offer: Offer; peak: typeof resources.Type };

export function evaluateCapacity(
  sample: typeof publication.Type,
  environmentId: string,
  projectId: string,
  now: number,
  claims: readonly Claim[],
  estimate?: AgentWorkloadEstimate | typeof resources.Type,
  role: ExecutionRole | "discovery" = "worker",
  margin?: Demand,
  measurement?: { value?: string },
): Decision {
  if (sample.environmentId !== environmentId) return { reason: "wrong capacity controller" };
  if (
    sample.sampledAt > now ||
    sample.expiresAt <= now ||
    sample.expiresAt - sample.sampledAt > 15000
  )
    return { reason: "stale capacity decision" };
  if (sample.state !== "admit") return { reason: "capacity controller: " + sample.state };
  const { execution } = sample;
  if (
    !sample.machine ||
    !execution ||
    (role === "discovery" ? !execution.worker && !execution.manager : !execution[role])
  )
    return { reason: "not a verified development machine for this role" };
  const approved = Object.hasOwn(sample.projects, projectId)
    ? sample.projects[projectId]
    : undefined;
  if (!approved?.bytes || !approved.millicores) return { reason: "no approved Project demand" };
  const peak = {
    bytes: Math.max(approved.bytes, estimate?.bytes ?? 0),
    millicores: Math.max(approved.millicores, estimate?.millicores ?? 0),
  };
  let { bytes, millicores } = sample.available;
  for (const claim of claims) {
    const entry = sample.accounted[claim.thread_id];
    const credit = entry?.requestId === claim.request_id ? entry : undefined;
    bytes -= Math.max(0, claim.peak_bytes - (credit?.bytes ?? 0));
    millicores -= Math.max(0, claim.peak_millicores - (credit?.millicores ?? 0));
  }
  if (
    margin &&
    (bytes - peak.bytes < margin.bytes || millicores - peak.millicores < margin.millicores)
  )
    return { reason: "thin capacity margin" };
  if (measurement) {
    if (bytes < peak.bytes)
      measurement.value = `Memory after pending demand: ${bytes} bytes available, ${peak.bytes} needed`;
    else if (millicores < peak.millicores)
      measurement.value = `CPU after pending demand: ${millicores} millicores available, ${peak.millicores} needed`;
  }
  if (bytes < peak.bytes) return { reason: MEMORY_SHORTAGE };
  if (millicores < peak.millicores) return { reason: CPU_SHORTAGE };
  return {
    peak,
    offer: {
      environmentId,
      machine: sample.machine,
      execution,
      managerCapable: execution.manager,
      expiresAt: sample.expiresAt,
      headroom: Math.min(bytes / peak.bytes, millicores / peak.millicores),
      resources: { available: { bytes, millicores }, peak },
    },
  };
}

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

function peakDemand(previous?: Demand, next?: Demand): Demand {
  return {
    bytes: Math.max(initialDemand.bytes, previous?.bytes ?? 0, next?.bytes ?? 0),
    millicores: Math.max(
      initialDemand.millicores,
      previous?.millicores ?? 0,
      next?.millicores ?? 0,
    ),
  };
}

// The sampler validates current host identity and holds on every read. Its
// available room excludes resident use, but not this server's pending ledger.
// Missing coverage asks for a detailed check, never an unconditional launch.
export const BackgroundCapacity = Context.Reference<Effect.Effect<string | undefined, unknown>>(
  "t3/agentMachines/BackgroundCapacity",
  { defaultValue: () => Effect.succeed(undefined) },
);

export const makeAdmission = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const refill = yield* makeAdmissionRefill;
  let recovering = false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, dbPath } = yield* ServerConfig;
  const file = path.join(stateDir, "agent-capacity.json");
  const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;

  const background = yield* BackgroundCapacity;
  const platform = yield* HostProcessPlatform;
  const controller =
    (yield* DestinationController) ??
    configuredController(
      platform,
      yield* HostProcessHostname,
      (yield* HostProcessEnvironment).T3CODE_AGENT_CAPACITY_CONTROLLER,
    );
  // Read the original creation, including its metadata, never the import envelope.
  // Execution role is for accounting and replay only. Roles verifies authority separately.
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
  const readCreation = Effect.fnUntraced(function* (original: string | null) {
    if (original === null) return { role: undefined, estimate: undefined };
    const metadata = yield* decodeCreationMetadata(original);
    const accounting = metadata.agentExecutionRole;
    if (metadata.remoteManager && accounting !== undefined && accounting !== "manager")
      return yield* new ConflictingAgentRoles({ message: "Conflicting agent creation roles." });
    const role: ExecutionRole | undefined = metadata.remoteManager ? "manager" : accounting;
    return { role, estimate: metadata.agentEstimate };
  });

  const observed = new Map<string, Demand>();
  const checkCapacity = (
    projectId: string,
    estimate?: AgentWorkloadEstimate,
    role: ExecutionRole | "discovery" = "worker",
    capture?: (raw: string, snapshot: CheckSnapshot, authority?: string) => void,
    reserved?: {
      peak: Demand;
      original: string;
      authority: string | undefined;
      threadId: string;
      requestId: string;
      hold: HoldGate;
      replay: boolean;
    },
    expansion = false,
  ) =>
    Effect.gen(function* () {
      const claims =
        yield* sql<Claim>`SELECT thread_id, request_id, peak_bytes, peak_millicores FROM agent_admission`;
      // Only the reservation inserted in this transaction may be excluded.
      const otherClaims = reserved
        ? claims.filter(
            (c) => c.thread_id !== reserved.threadId || c.request_id !== reserved.requestId,
          )
        : claims;
      if (reserved && otherClaims.length !== claims.length - 1)
        return { reason: "missing destination reservation" } as const;
      refill.drain?.expire(yield* Clock.currentTimeMillis, otherClaims);
      const ticket = yield* RefillTicket;
      const measurement = yield* CapacityMeasurement;
      const evaluate = (...args: Parameters<typeof evaluateCapacity>): Decision => {
        if (measurement) delete measurement.value;
        const [sample, environment, project, now, active, forecast, execution, margin] = args;
        const decision = evaluateCapacity(
          sample,
          environment,
          project,
          now,
          active,
          forecast,
          execution,
          margin,
          measurement,
        );
        if (!refill.drain || reserved?.replay || (!reserved && !ticket && !expansion))
          return decision;
        if (role === "discovery" && !ticket?.requestId) return decision;
        const approved = sample.projects[project];
        if (!approved) return decision;
        const refusal = refill.drain.check(
          ticket,
          reserved?.requestId,
          {
            bytes: Math.max(approved.bytes, forecast?.bytes ?? 0),
            millicores: Math.max(approved.millicores, forecast?.millicores ?? 0),
          },
          sample,
          otherClaims,
          "reason" in decision ? decision.reason : undefined,
          projectId,
        );
        if (refusal && measurement && "offer" in decision)
          measurement.value = "Waiting for an older capacity request to drain";
        return refusal ? { reason: refusal } : decision;
      };
      if (controller) {
        // Unnamed work is its own profile. A drained build must not raise
        // the next manager's forecast. All outstanding claims still count.
        const workload = estimate?.workload;
        const key = JSON.stringify([projectId, workload]);
        const demand =
          expansion && estimate
            ? { bytes: estimate.bytes, millicores: estimate.millicores }
            : peakDemand(observed.get(key), reserved?.peak ?? estimate);
        // Discovery is advisory. At launch this read and the all-Project
        // ledger above are inside the writer transaction that commits the
        // turn receipt. A competing manager cannot spend the same room.
        const dispatch =
          !expansion &&
          demand.bytes === initialDemand.bytes &&
          demand.millicores === initialDemand.millicores &&
          !/(?:^|[:/._ -])(?:release|build|install|setup|test|tests|suite|checkout|packaging|typecheck)(?:$|[:/._ -])/i.test(
            workload ?? "",
          );
        if (dispatch) {
          const cached = yield* background;
          if (cached !== undefined) {
            const answer = yield* decodeDirect(cached);
            const inspectedAt = yield* Clock.currentTimeMillis;
            const sample = {
              ...answer,
              projects: { [projectId]: peakDemand(observed.get(key), demand) },
              accounted: answer.accounted ?? {},
            };
            const burst = answer.burst ?? { bytes: 0, millicores: 0 };
            // Leave one ordinary start of slack, plus observed variability.
            // Recovery needs a second interval of burst protection.
            const intervals = recovering ? 2 : 1;
            const decision = evaluate(
              sample,
              environmentId,
              projectId,
              inspectedAt,
              otherClaims,
              demand,
              role,
              {
                bytes: initialDemand.bytes + intervals * burst.bytes,
                millicores: initialDemand.millicores + intervals * burst.millicores,
              },
            );
            // Re-measure when another ordinary start would no longer fit.
            // Never turn a hold or an ineligible destination into a retry.
            if ("offer" in decision) {
              recovering = false;
              return decision;
            } else if (
              decision.reason !== "thin capacity margin" &&
              decision.reason !== "stale capacity decision"
            )
              return decision;
            recovering = true;
          }
        }
        const running =
          !expansion && otherClaims.length > 0
            ? yield* sql<{
                thread_id: string;
                request_id: string;
                original: string | null;
                phase_workload: string | null;
              }>`SELECT a.thread_id,a.request_id,
                (SELECT json_extract(m.source_json,'$.backlog.nextPhase.workload') FROM manager_phases m
                 WHERE m.request_id=a.request_id AND m.next_worker_id=a.thread_id) AS phase_workload,
                 (${originalCreation(sql`a.thread_id`)}) AS original FROM agent_admission a
              JOIN projection_threads t ON t.thread_id = a.thread_id
              WHERE a.running=1 AND t.project_id=${projectId}
              AND NOT EXISTS (SELECT 1 FROM agent_phase_demand d WHERE d.thread_id=a.thread_id
                AND d.request_id=a.request_id AND d.released=0)`
            : [];
        const matching = yield* Effect.filter(running, ({ original, phase_workload }) =>
          Effect.map(
            readCreation(original),
            (prior) => (phase_workload ?? prior.estimate?.workload) === workload,
          ),
        );
        const providers = matching.flatMap(({ thread_id }) => {
          const root = providerRoot(thread_id);
          return root ? [{ threadId: thread_id, root }] : [];
        });
        const stillRunning = Effect.forEach(providers, ({ threadId, root }) =>
          Effect.map(root.isRunning, (live) => live && providerRoot(threadId) === root),
        ).pipe(Effect.map((states) => states.every(Boolean)));
        if (!(yield* stillRunning)) return { reason: "provider changed during admission" } as const;
        const started = yield* Clock.currentTimeMillis;
        const raw = yield* controller({
          environmentId,
          projectId,
          role,
          demand,
          launch: !!reserved || expansion,
          phase: dispatch ? "dispatch" : "work",
          ledger: dbPath,
          ...(providers.length ? { providerPids: providers.map(({ root }) => root.pid) } : {}),
        });
        if (!(yield* stillRunning)) return { reason: "provider changed during admission" } as const;
        const answer = yield* decodeDirect(raw);
        const inspectedAt = yield* Clock.currentTimeMillis;
        if (answer.sampledAt < started) return { reason: "stale capacity decision" } as const;
        const identity = JSON.stringify([
          answer.machine,
          answer.boot,
          answer.issuer,
          answer.execution,
        ]);
        if (reserved?.original && reserved.original !== identity)
          return { reason: "destination authority changed during admission" } as const;
        let measured = workload && !providers.length ? undefined : answer.projects?.[projectId];
        // Office can still attribute resident usage after a provider handle
        // is gone. Only accept credit for the exact running request.
        for (const claim of matching) {
          const entry = answer.accounted?.[claim.thread_id];
          if (entry?.requestId === claim.request_id) measured = peakDemand(measured, entry);
        }
        // Concurrent discovery may already have observed a higher peak.
        const peak = expansion ? demand : peakDemand(observed.get(key), measured);
        const sample = {
          ...answer,
          projects: { [projectId]: peak },
          accounted: answer.accounted ?? {},
        };
        const result = evaluate(
          sample,
          environmentId,
          projectId,
          inspectedAt,
          otherClaims,
          demand,
          role,
        );
        // A valid measurement still raises the floor when room is insufficient.
        if (
          measured &&
          ("offer" in result || result.reason === MEMORY_SHORTAGE || result.reason === CPU_SHORTAGE)
        ) {
          observed.set(key, peak);
        }
        capture?.(identity, { sample, claims: otherClaims, inspectedAt });
        return result;
      }
      const info = yield* fs.stat(file);
      if (info.type !== "File" || info.size > 1048576n)
        return { reason: "invalid capacity publication" } as const;
      const raw = yield* fs.readFileString(file);
      const sample = yield* decode(raw);

      const authorityFile = file + ".sqlite";
      const authorityId = Effect.gen(function* () {
        const stat = yield* fs.stat(authorityFile);
        return JSON.stringify([stat.dev, Option.getOrThrow(stat.ino)]);
      });
      if (reserved) {
        const pinned = reserved.authority ?? (yield* authorityId);
        // SQLite locks the opened inode. A rename can leave that lock intact
        // while a different publication becomes authoritative at this path.
        const verify = Effect.gen(function* () {
          if ((yield* authorityId) !== pinned)
            return "destination authority changed during admission";
          const now = yield* Clock.currentTimeMillis;
          return now < sample.sampledAt || now >= sample.expiresAt
            ? "stale capacity decision"
            : null;
        }).pipe(Effect.orElseSucceed(() => "capacity controller unavailable"));
        const current = yield* Effect.try(() => {
          const gate = new NodeSqlite.DatabaseSync(file + ".sqlite", { readOnly: true });
          reserved.hold(gate, verify);
          gate.exec("BEGIN");
          return (
            gate.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete" &&
            gate.prepare("SELECT decision FROM authority WHERE id=1").get()?.decision === raw
          );
        });
        if (!current || !sample.boot || !sample.generation || pinned !== (yield* authorityId))
          return { reason: "destination authority changed during admission" } as const;
      }
      const inspectedAt = yield* Clock.currentTimeMillis;
      if (capture) capture(raw, { sample, claims: otherClaims, inspectedAt }, yield* authorityId);
      const result = evaluate(
        sample,
        environmentId,
        projectId,
        inspectedAt,
        otherClaims,
        reserved?.peak ?? estimate,
        role,
      );
      if (reserved?.original && !("reason" in result) && reserved.original !== raw) {
        // A refresh replaces the JSON, but the publisher keeps its SQLite gate.
        // Re-evaluate all demand against the pinned generation above.
        const prior = yield* decode(reserved.original);
        if (
          !prior.generation ||
          prior.generation === sample.generation ||
          prior.boot !== sample.boot ||
          prior.machine !== sample.machine ||
          prior.environmentId !== sample.environmentId ||
          prior.sampledAt > sample.sampledAt ||
          JSON.stringify(prior.execution) !== JSON.stringify(sample.execution)
        )
          return { reason: "destination authority changed during admission" } as const;
      }
      return result;
    }).pipe(
      Effect.timeout(controller ? "5 seconds" : "1 second"),
      Effect.orElseSucceed((): Decision => ({ reason: "capacity controller unavailable" })),
    );

  const inspect = (
    projectId: string,
    estimate?: AgentWorkloadEstimate,
    linked?: { homeId: string; requestId: string },
  ) =>
    Effect.gen(function* () {
      const attempt = checkCapacity(projectId, estimate, "discovery");
      const drain = refill.drain;
      if (
        !drain ||
        !estimate ||
        !linked?.homeId ||
        !linked.requestId.startsWith(AGENT_FIRST_MESSAGE_PREFIX) ||
        !linked.requestId.includes(":" + MANAGER_PHASE_PREFIX)
      )
        return yield* attempt;
      const ticket = drain.linked(
        linked.homeId,
        projectId,
        linked.requestId,
        yield* Clock.currentTimeMillis,
      );
      const decision = yield* attempt.pipe(Effect.provideService(RefillTicket, ticket));
      if (!drain.has(ticket) || ("reason" in decision && !isCapacityShortage(decision.reason)))
        drain.forget(ticket);
      return decision;
    });

  const phaseCheck = Effect.fnUntraced(function* (
    projectId: string,
    estimate?: AgentWorkloadEstimate,
  ) {
    let captured: { raw: string; snapshot: CheckSnapshot } | undefined;
    const decision = yield* checkCapacity(projectId, estimate, "discovery", (raw, snapshot) => {
      captured = { raw, snapshot };
    });
    if (!controller && captured && "reason" in decision && refusal(decision.reason)) {
      const { sample, claims, inspectedAt } = captured.snapshot;
      // The reader can only reproduce a refusal supported by approved demand.
      const base = evaluateCapacity(
        sample,
        environmentId,
        projectId,
        inspectedAt,
        claims,
        undefined,
        "discovery",
      );
      if (
        sample.boot?.trim() &&
        sample.generation?.trim() &&
        "reason" in base &&
        base.reason === decision.reason &&
        matchesAuthority(file, captured.raw)
      )
        return { decision, snapshot: captured.snapshot };
    }
    return { decision, snapshot: undefined };
  });

  const inspectPhase = (scope: PhaseCapacityScope, estimate?: AgentWorkloadEstimate) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const save =
          scope.destinationId === environmentId ? yield* beginInspection(sql, scope) : undefined;
        if (!save) return { reason: "invalid phase capacity scope" } as const;
        const { decision, snapshot } = yield* phaseCheck(scope.projectId, estimate);
        if (snapshot) yield* save(snapshot);
        return decision;
      }),
    );

  const phaseCapacitySource = (
    pending: Parameters<typeof readInspection>[1],
  ): Effect.Effect<PhaseCapacitySource> =>
    Effect.gen(function* () {
      if (pending.destinationId !== environmentId) return {};
      const { snapshot } = yield* phaseCheck(pending.projectId);
      if (!snapshot) return {};
      const inspection = yield* readInspection(sql, pending, snapshot);
      return inspection ? { inspection, current: snapshot.sample } : {};
    }).pipe(Effect.orElseSucceed(() => ({})));

  const creation = Effect.fnUntraced(function* (threadId: string) {
    const [row] = yield* originalCreation(threadId);
    return yield* readCreation(row?.original ?? null);
  });
  const creationRole = (threadId: string) =>
    creation(threadId).pipe(Effect.map((record) => record.role));
  const creationEstimate = (threadId: string) =>
    creation(threadId).pipe(Effect.map((record) => record.estimate));

  // The engine calls this inside the same write transaction as the turn and
  // its receipt. A rollback releases the claim. Receipt replay skips it.
  const reserve = (
    projectId: string,
    threadId: string,
    requestId: string,
    estimate?: AgentWorkloadEstimate,
    approvedPhase?: AgentWorkloadEstimate,
  ) =>
    Effect.gen(function* () {
      const stored = yield* creation(threadId).pipe(Effect.result);
      if (stored._tag === "Failure")
        return "Could not verify the original agent role and workload estimate.";
      const { role, estimate: original } = stored.success;
      if (original && estimate && !matchesAgentEstimate(original, estimate))
        return "Retry with the original workload estimate.";
      const [existing] = yield* sql<Claim>`SELECT thread_id, request_id, peak_bytes, peak_millicores
        FROM agent_admission WHERE thread_id = ${threadId}`;
      if (existing && existing.request_id !== requestId)
        return "Previous agent turn has not drained.";
      let revision = "";
      let authority: string | undefined;
      // An approved phase is a new turn. Its forecast is independent of
      // the initial create estimate, which remains immutable on retries.
      const forecast = approvedPhase ?? original ?? estimate;
      // Direct controllers measure once, at commit. The provisional row
      // is invisible outside this transaction and rolls back on refusal.
      const decision = existing
        ? { peak: { bytes: existing.peak_bytes, millicores: existing.peak_millicores } }
        : controller
          ? { peak: peakDemand(undefined, forecast) }
          : yield* checkCapacity(projectId, forecast, role, (raw, _snapshot, gate) => {
              authority = gate;
              revision = raw;
            });
      if ("reason" in decision) return decision.reason;
      if (!existing)
        yield* sql`INSERT INTO agent_admission (thread_id, request_id, peak_bytes, peak_millicores)
      VALUES (${threadId}, ${requestId}, ${decision.peak.bytes}, ${decision.peak.millicores})`;
      // Re-read the destination publication as the final operation under
      // SQLite's writer lock. Roll back the whole turn on a new hold, an
      // expired offer, or an increase beyond the amount actually reserved.
      return (hold: HoldGate) =>
        checkCapacity(projectId, forecast, role, undefined, {
          peak: decision.peak,
          original: revision,
          authority,
          threadId,
          requestId,
          replay: !!existing,
          hold,
        }).pipe(
          Effect.flatMap((latest) =>
            Effect.gen(function* () {
              if ("reason" in latest) return latest.reason;
              if (controller && !existing) {
                const updated = yield* sql`UPDATE agent_admission
                SET peak_bytes=${latest.peak.bytes}, peak_millicores=${latest.peak.millicores}
                WHERE thread_id=${threadId} AND request_id=${requestId}
                RETURNING thread_id`;
                return updated.length === 1 ? null : "missing destination reservation";
              }
              if (
                latest.peak.bytes > decision.peak.bytes ||
                latest.peak.millicores > decision.peak.millicores
              )
                return "destination demand changed during admission";
              return null;
            }),
          ),
          Effect.orElseSucceed(() => "capacity controller unavailable"),
        );
    });

  // Called after projection, in the event transaction. A Stop request by
  // itself is not proof that a running provider has relinquished capacity.
  const reconcile = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      if (event.type === "thread.session-set") {
        const status = event.payload.session.status;
        if (status === "running") {
          const started = yield* sql<{
            request_id: string;
          }>`UPDATE agent_admission SET running = 1 WHERE thread_id = ${event.aggregateId} RETURNING request_id`;
          refill.drain?.expire(yield* Clock.currentTimeMillis, started);
          const root = providerRoot(event.aggregateId);
          if (controller && platform === "linux" && root) {
            // Only credit a live provider of this request. Without a stable
            // identity its full forecast remains outstanding.
            const pin = yield* Effect.gen(function* () {
              const boot = (yield* fs.readFileString("/proc/sys/kernel/random/boot_id")).trim();
              const stat = yield* fs.readFileString("/proc/" + root.pid + "/stat");
              const birth = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
              if (
                Number.isSafeInteger(birth) &&
                birth > 0 &&
                boot &&
                (yield* root.isRunning) &&
                providerRoot(event.aggregateId) === root
              )
                return { boot, birth };
              return undefined;
            }).pipe(Effect.orElseSucceed(() => undefined));
            if (pin)
              yield* sql`INSERT OR REPLACE INTO office_provider
                SELECT thread_id,request_id,${pin.boot},${root.pid},${pin.birth}
                FROM agent_admission WHERE thread_id=${event.aggregateId}`;
          }
          return false;
        }
        if (status === "starting" || event.payload.session.activeTurnId !== null) return false;
        if (status === "error" || status === "stopped" || status === "interrupted") {
          // Session reconciliation (including cold-start orphan recovery) has
          // closed the provider. A Stop request alone never enters this path.
          const released = yield* sql`DELETE FROM agent_admission
            WHERE thread_id = ${event.aggregateId} AND NOT EXISTS (
              SELECT 1 FROM projection_turns WHERE thread_id = ${event.aggregateId}
                AND state IN ('pending', 'running')
            ) RETURNING thread_id`;
          return released.length > 0;
        }
        if (status === "ready" || status === "idle") {
          const released = yield* sql`DELETE FROM agent_admission
            WHERE thread_id = ${event.aggregateId} AND running = 1 RETURNING thread_id`;
          return released.length > 0;
        }
      } else if (event.type === "thread.turn-interrupt-requested") {
        if (event.payload.turnId !== undefined || !event.commandId?.startsWith(AGENT_STOP_PREFIX))
          return false;
        const released = yield* sql`DELETE FROM agent_admission
          WHERE thread_id = ${event.aggregateId} AND running = 0
          AND EXISTS (
            SELECT 1 FROM projection_thread_messages m
            WHERE m.thread_id = agent_admission.thread_id AND m.message_id = agent_admission.request_id
              AND json_extract(m.source_json, '$.kind') = 'agent'
              AND ${event.commandId} = ${AGENT_STOP_PREFIX} || json_extract(m.source_json, '$.replyTo')
                || ':' || m.thread_id || ':' || m.message_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM projection_turns p WHERE p.thread_id = agent_admission.thread_id
              AND p.pending_message_id = agent_admission.request_id AND p.state = 'pending'
          ) RETURNING thread_id`;
        return released.length > 0;
      } else if (event.type === "thread.activity-appended") {
        const { kind, payload } = event.payload.activity;
        if (!isFailure(payload)) return false;
        const dropped =
          kind === "agent-send.dropped" &&
          event.commandId === "cp-stopped-start:" + payload.requestId;
        if (!dropped && kind !== "provider.turn.start.failed" && kind !== "context-compaction")
          return false;
        const released = yield* sql`DELETE FROM agent_admission
          WHERE thread_id = ${event.aggregateId} AND request_id = ${payload.requestId}
            AND running = 0 RETURNING thread_id`;
        return released.length > 0;
      } else if (event.type !== "thread.deleted" && event.type !== "thread.archived") return false;
      const released = yield* sql`DELETE FROM agent_admission
        WHERE thread_id = ${event.aggregateId} RETURNING thread_id`;
      return released.length > 0;
    });
  return {
    phase: phaseReservations(
      sql,
      (project, thread, estimate) =>
        Effect.gen(function* () {
          if (!controller) return { reason: "Phase expansion requires a direct host controller" };
          const role = yield* creationRole(thread);
          return yield* checkCapacity(project, estimate, role, undefined, undefined, true);
        }),
      refill.notify,
    ),
    inspect,
    inspectPhase,
    phaseCapacitySource,
    creationRole,
    creationEstimate,
    reserve,
    reconcile,
    refill,
  };
});

export class AgentAdmission extends Context.Service<
  AgentAdmission,
  Effect.Success<typeof makeAdmission>
>()("t3/agentMachines/admission/AgentAdmission") {}
export const admissionLayer = Layer.effect(AgentAdmission, makeAdmission);
export const inspectAdmission = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(AgentAdmission);
  return (
    projectId: string,
    estimate?: AgentWorkloadEstimate,
    linked?: { homeId: string; requestId: string },
  ) =>
    Option.isSome(service)
      ? service.value.inspect(projectId, estimate, linked)
      : Effect.succeed<Decision>({ reason: "capacity controller unavailable" });
});
