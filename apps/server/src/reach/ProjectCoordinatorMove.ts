import { archivePath, createMoveArchive, moveArchiveReader } from "./projectMoveArchive.ts";
import { incomingMove, readMoveChunk } from "./projectMoveChunks.ts";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import {
  AgentMachinesError,
  ProjectId,
  ThreadId,
  type AgentMachinesInput,
  type OrchestrationProjectShell,
  type AgentMachinesResult,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { RemoteAgentStore } from "../agentMachines/RemoteAgentStore.ts";
import {
  WorkerRoute,
  hasReturnedWorkerRoute,
  openWorkerRoutes,
  verifyWorkers,
  rememberWorkerRoutes,
  bindWorkerReturns,
} from "./projectMoveAgentRoutes.ts";
import { AgentMachines } from "../agentMachines/AgentMachines.ts";
import { ServerConfig } from "../config.ts";
import { makeProjectReadiness, missingReadiness } from "../agentMachines/projectReadiness.ts";
import { workspaceFingerprint } from "../agentMachines/workspaceFingerprint.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { HostTimeZoneSource } from "../schedules/hostZone.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { Reach } from "./Reach.ts";
import { reserveProjectReturn } from "./projectMoveReturnFence.ts";
import { makeMoveProgress, makeSourceProgress, MoveReporter } from "./projectMoveProgress.ts";
import { checkManagerForwarding, makeProjectMoveData } from "./projectMoveData.ts";
import {
  acquireProjectMoveFence,
  guardManagerPhases,
  releaseProjectMoveFence,
  projectMoveFenceOwner,
} from "./projectMoveFence.ts";
import {
  MoveSnapshot,
  CheckoutSelection,
  MoveRequirements,
  ProjectMoveReply,
  type ProjectMoveStep,
} from "./projectMoveProtocol.ts";
import {
  checkoutOptions,
  checkCheckoutRoots,
  moveRepositoryKey,
  matchMoveProject,
} from "./projectCheckoutSelection.ts";
import { verifyProjectIntegrations } from "./projectMoveReadiness.ts";

type Input = Extract<AgentMachinesInput, { action: "coordinatorMove" }>;
type Status = NonNullable<AgentMachinesResult["coordinatorMove"]>;
type Requirements = typeof MoveRequirements.Type;
type Selection = NonNullable<Requirements["checkoutSelection"]>;
type Receipt = {
  readonly project_id: string;
  readonly move_id: string;
  readonly peer_id: string;
  readonly peer_project_id: string;
  readonly role: "source" | "target";
  readonly phase: string;
  readonly digest: string | null;
  readonly backup: string | null;
  readonly target_digest: string | null;
  readonly requirements: string | null;
};
interface Service {
  manage(input: Input): Effect.Effect<AgentMachinesResult, AgentMachinesError>;
  step(peer: string, input: ProjectMoveStep): Effect.Effect<ProjectMoveReply, AgentMachinesError>;
}
const refusal = (detail: string) => new AgentMachinesError({ detail });

class MoveArchiveError extends Data.TaggedError("MoveArchiveError")<{ message: string }> {}
export class ProjectCoordinatorMove extends Context.Reference<Service>(
  "t3/ProjectCoordinatorMove",
  {
    defaultValue: () => ({
      manage: () => Effect.fail(refusal("Coordinator moves are unavailable.")),
      step: () => Effect.fail(refusal("Coordinator moves are unavailable.")),
    }),
  },
) {}
const sameWorkerRoutes = Schema.toEquivalence(Schema.Array(WorkerRoute));
const matchesWorkerRoutes = (bundle: MoveSnapshot, requirements: Requirements) =>
  sameWorkerRoutes(
    openWorkerRoutes(bundle.agents, "", bundle.project.projectId),
    requirements.workers,
  );
const sameSelection = Schema.toEquivalence(Schema.UndefinedOr(CheckoutSelection));
const requirementsJson = Schema.fromJsonString(MoveRequirements);
const encodeRequirements = Schema.encodeEffect(requirementsJson);
const decodeRequirements = Schema.decodeUnknownEffect(requirementsJson);
const localBackupJson = Schema.fromJsonString(
  Schema.Struct({
    ...MoveSnapshot.fields,
    incomingArchive: Schema.optionalKey(MoveSnapshot.fields.archive),
    localFileModes: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
      ),
    ),
  }),
);
const encodeLocalBackup = Schema.encodeEffect(localBackupJson);
const decodeLocalBackup = Schema.decodeUnknownEffect(localBackupJson);
const encodeBackup = Schema.encodeEffect(Schema.fromJsonString(MoveSnapshot));
const encodeApproval = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.String,
      MoveRequirements,
      Schema.String,
      Schema.String,
    ]),
  ),
);
const decodeBackup = Schema.decodeUnknownEffect(Schema.fromJsonString(MoveSnapshot));
const safeError = (error: { message: string }) => refusal(error.message);
export const makeProjectCoordinatorMove = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  // An independent SQLite connection serializes move operations across server processes.
  // Process exit releases its file lock, including after an unacknowledged peer call.
  // Keeping it off the orchestration database lets turns and readbacks use their own transactions.
  const serialize = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          const db = new NodeSqlite.DatabaseSync(
            config.stateDir + "/project-coordinator-move-lock.sqlite",
          );
          try {
            db.exec("PRAGMA busy_timeout=0");
            db.exec("BEGIN IMMEDIATE");
            return db;
          } catch (cause) {
            db.close();
            throw cause;
          }
        },
        catch: () =>
          refusal("Could not acquire the coordinator move lock. Refresh the receipt and retry."),
      }),
      () => work,
      (db) => Effect.sync(() => db.close()),
    );
  const cryptoService = yield* Crypto.Crypto;
  const data = yield* makeProjectMoveData;
  // Archive hashes bind the wire representation, which includes local Project IDs.
  // Only the portable history digest participates in cross-machine verification.
  const portable = ({ archive: _archive, ...snapshot }: MoveSnapshot) => snapshot;
  const root = (yield* Path.Path).join(config.stateDir, "project-move-archives");
  const io = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new MoveArchiveError({
          message: cause instanceof Error ? cause.message : "Move archive operation failed.",
        }),
    });
  const captureArchive = (id: string, path: string) =>
    Effect.acquireUseRelease(
      io(() => createMoveArchive(root, path)),
      (writer) =>
        Effect.gen(function* () {
          const snapshot = yield* data.capture(id, (index, text) =>
            io(() => writer.append(index, text)),
          );
          const archive = yield* io(() => writer.finish(snapshot.historyCount));
          return { ...snapshot, archive };
        }),
      (writer) => Effect.promise(() => writer.close()),
    );
  const reader = (path: string, snapshot: MoveSnapshot) =>
    io(() => moveArchiveReader(path, snapshot.archive, snapshot.historyCount)).pipe(
      Effect.map((read) => (index: number) => io(() => read(index))),
    );
  const snapshots = yield* ProjectionSnapshotQuery;
  const machines = yield* AgentMachines;
  const reach = yield* Reach;
  const self = (yield* reach.self).environmentId;
  const agentStore = yield* RemoteAgentStore;
  const settings = yield* ServerSettingsService;
  const hostZone = yield* HostTimeZoneSource;
  const providers = yield* ProviderRegistry;
  const readiness = yield* makeProjectReadiness;
  // Older receipts can contain inline histories. Never send them to the JS
  // reader or advance a fence before checking the local backup format.
  const latest = (project: string, statusOnly = false) =>
    sql<Receipt>`SELECT project_id, move_id, peer_id, peer_project_id, role, phase,
      digest, target_digest, requirements,
      CASE WHEN ${statusOnly ? 1 : 0} OR phase='rolled-back' THEN NULL
           WHEN json_valid(backup) THEN
             CASE WHEN json_type(backup,'$.archive')='object'
                       AND json_type(backup,'$.historyDigest')='text'
                       AND json_type(backup,'$.historyCount')='integer' THEN backup END
      END AS backup
    FROM project_move_receipts
    WHERE project_id = ${project} ORDER BY rowid DESC LIMIT 1`.pipe(
      Effect.flatMap(([receipt]) =>
        !statusOnly && receipt && receipt.phase !== "rolled-back" && !receipt.backup
          ? Effect.fail(
              refusal("Incompatible move receipt. Recover this move with its original version."),
            )
          : Effect.succeed(receipt),
      ),
    );
  const insert = (r: Receipt) => sql`INSERT INTO project_move_receipts
    (project_id,move_id,peer_id,peer_project_id,role,phase,digest,backup,target_digest,requirements) VALUES
    (${r.project_id},${r.move_id},${r.peer_id},${r.peer_project_id},${r.role},${r.phase},${r.digest},${r.backup},${r.target_digest},${r.requirements})`;
  const phase = (r: Receipt, next: string, digest = r.digest) => sql`UPDATE project_move_receipts
    SET phase=${next}, digest=${digest} WHERE project_id=${r.project_id} AND move_id=${r.move_id}`;
  const project = (id: string) =>
    snapshots
      .getProjectShellById(ProjectId.make(id))
      .pipe(
        Effect.flatMap((p) =>
          Option.isSome(p) &&
          p.value.assistant?.scope !== "global" &&
          !p.value.assistant?.archivedAt
            ? Effect.succeed(p.value)
            : Effect.fail(refusal("Select an active Project.")),
        ),
      );
  const verificationProject = (id: string, expectedRoot?: string) =>
    project(id).pipe(
      Effect.flatMap((p) =>
        !expectedRoot || p.workspaceRoot === expectedRoot
          ? Effect.succeed(p)
          : Effect.fail(refusal("The selected checkout registration changed.")),
      ),
    );
  const checkout = (
    p: OrchestrationProjectShell,
    excludeProjectFiles = false,
    splitProjectFiles = false,
  ) =>
    Effect.gen(function* () {
      if (!p.repositoryIdentity)
        return yield* refusal("Register the Project repository on both machines.");
      const identity = p.repositoryIdentity;
      const fp = yield* Effect.tryPromise({
        try: () =>
          workspaceFingerprint(
            p.workspaceRoot,
            identity,
            excludeProjectFiles,
            splitProjectFiles,
            true,
          ),
        catch: () => refusal("Could not verify the Project checkout."),
      });
      return {
        repository: moveRepositoryKey(identity),
        branch: fp.branch,
        commit: fp.commit,
        digest: fp.digest,
        ...(fp.postInstallDigest ? { postInstallDigest: fp.postInstallDigest } : {}),
        ...(fp.projectFilesDigest ? { projectFilesDigest: fp.projectFilesDigest } : {}),
      };
    });
  const requirements = (id: string, returning = false, selection?: Selection) =>
    Effect.gen(function* () {
      const p = yield* project(id);
      if (!p.assistant) return yield* refusal("Select a Project with a coordinator.");
      const thread = yield* snapshots.getThreadShellById(
        ThreadId.make(p.assistant.coordinatorThreadId),
      );
      if (Option.isNone(thread)) return yield* refusal("The coordinator thread is unavailable.");
      const cfg = yield* settings.getSettings;
      const verification = returning
        ? yield* verificationProject(id, selection?.destinationRoot)
        : yield* verificationProject(selection?.sourceProjectId ?? id, selection?.sourceRoot);
      yield* checkCheckoutRoots(sql, id);
      if (verification.id !== id) yield* checkCheckoutRoots(sql, verification.id, id);
      const separateSource = !!selection && !returning && verification.id !== p.id;
      // When the Project is the checkout, its role files and memory are
      // independently bound by both snapshot digests and restored on rollback.
      // The Git index and all other workspace bytes must still match.
      const { projectFilesDigest, ...proof } = yield* checkout(
        verification,
        !separateSource,
        separateSource,
      );
      const boundSelection =
        selection && projectFilesDigest
          ? { ...selection, sourceProjectFilesDigest: projectFilesDigest }
          : selection;
      return {
        ...(boundSelection ? { checkoutSelection: boundSelection } : {}),
        checkout: proof,
        workers: openWorkerRoutes(yield* agentStore.listForMove, self, id),
        scheduleZone: p.assistant.schedules?.length ? hostZone().zone : null,
        model: thread.value.modelSelection,
        integrations: separateSource
          ? [
              ...new Set([
                ...(cfg.agentPlacement.projectRequirements?.[id] ?? []),
                ...(cfg.agentPlacement.projectRequirements?.[verification.id] ?? []),
              ]),
            ]
          : (cfg.agentPlacement.projectRequirements?.[id] ?? []),
      };
    });
  const checkTarget = (
    id: string,
    req: Requirements,
    mode: "destination" | "staged" | "source" = "destination",
    sourceSelection?: Selection,
  ) =>
    Effect.gen(function* () {
      for (const worker of req.workers)
        if (yield* hasReturnedWorkerRoute(sql, worker.threadId))
          return yield* refusal("An existing worker still uses this machine for its return route.");
      yield* verifyWorkers(reach, req.workers);
      if (req.scheduleZone && hostZone().zone !== req.scheduleZone)
        return yield* refusal("The schedule time zones differ.");
      if (
        mode !== "source" &&
        req.checkoutSelection &&
        req.checkoutSelection.destinationProjectId !== id
      )
        return yield* refusal("The selected destination Project changed.");
      const p =
        mode === "source"
          ? yield* verificationProject(
              sourceSelection?.sourceProjectId ?? id,
              sourceSelection?.sourceRoot,
            )
          : yield* verificationProject(id, req.checkoutSelection?.destinationRoot);
      yield* checkCheckoutRoots(sql, id);
      if (p.id !== id) yield* checkCheckoutRoots(sql, p.id, id);
      const separateSource =
        mode === "source" && !!sourceSelection && sourceSelection.sourceProjectId !== id;
      const stagedDigest = mode === "staged" ? req.checkout.postInstallDigest : undefined;
      const local = yield* checkout(
        p,
        mode === "source" || !!stagedDigest || !req.checkout.postInstallDigest,
        separateSource,
      );
      if (separateSource && local.projectFilesDigest !== sourceSelection.sourceProjectFilesDigest)
        return yield* refusal(
          "The Project files in the separate source verification checkout changed.",
        );
      if (
        local.repository !== req.checkout.repository ||
        local.branch !== req.checkout.branch ||
        local.commit !== req.checkout.commit ||
        local.digest !== (stagedDigest ?? req.checkout.digest)
      )
        return yield* refusal("The repository, branch, commit or workspace contents differ.");
      const provider = yield* (
        providers.probeMoveProvider?.(req.model.instanceId) ?? Effect.succeed(undefined)
      );
      if (!provider)
        return yield* refusal("Could not verify the destination provider's current access.");
      if (!provider.models.some((model) => model.slug === req.model.model && !model.isCustom))
        return yield* refusal("The destination provider does not offer the coordinator model.");
      const evidence = yield* readiness(p, provider);
      const cfg = yield* settings.getSettings;
      const needed = [
        ...new Set([
          ...req.integrations,
          ...(cfg.agentPlacement.projectRequirements?.[id] ?? []),
          ...(cfg.agentPlacement.projectRequirements?.[p.id] ?? []),
        ]),
      ];
      const missing = missingReadiness(evidence, needed);
      if (missing) return yield* refusal(missing);
      yield* verifyProjectIntegrations(
        needed,
        p.workspaceRoot,
        req.checkout.repository,
        providers.verifyWorkspaceMcp?.(req.model.instanceId, p.workspaceRoot),
      );
      if (mode === "source" && id !== p.id && needed.includes("mcp")) {
        const coordinator = yield* project(id);
        yield* verifyProjectIntegrations(
          ["mcp"],
          coordinator.workspaceRoot,
          req.checkout.repository,
          providers.verifyWorkspaceMcp?.(req.model.instanceId, coordinator.workspaceRoot),
        );
      }
    });

  const acquireCheckout = (id: string, moveId: string, selection?: Selection) =>
    selection && selection.sourceProjectId !== id
      ? acquireProjectMoveFence(selection.sourceProjectId, moveId, id)
      : Effect.void;
  const confirmCheckout = (id: string, moveId: string, selection?: Selection) =>
    Effect.gen(function* () {
      if (!selection || selection.sourceProjectId === id) return;
      const [owned] =
        yield* sql`SELECT 1 FROM project_move_fences WHERE project_id=${selection.sourceProjectId}
        AND move_id=${moveId} AND checkout_for_project=${id}`;
      if (!owned) return yield* refusal("The selected source checkout fence cannot be confirmed.");
    });
  const releaseCheckout = (id: string, moveId: string, selection?: Selection) =>
    Effect.gen(function* () {
      if (!selection || selection.sourceProjectId === id) return;
      const [owned] =
        yield* sql`SELECT 1 FROM project_move_fences WHERE project_id=${selection.sourceProjectId}
        AND move_id=${moveId} AND checkout_for_project=${id}`;
      if (owned) yield* releaseProjectMoveFence(selection.sourceProjectId, moveId, id);
    });
  const runStep = (
    peer: string,
    input: Exclude<ProjectMoveStep, { action: "poll" }>,
  ): ReturnType<Service["step"]> =>
    serialize(
      Effect.gen(function* () {
        if (input.action === "checkoutOptions") {
          const rows = yield* sql<{
            project_id: string;
          }>`SELECT DISTINCT t.project_id FROM projection_threads t
            WHERE t.deleted_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM orchestration_events e WHERE e.aggregate_kind='thread' AND e.stream_id=t.thread_id
                AND e.event_type='thread.deleted' AND substr(e.command_id,1,19)='cp-project-cleanup:'
                AND NOT EXISTS (SELECT 1 FROM orchestration_events later WHERE later.aggregate_kind='thread'
                  AND later.stream_id=t.thread_id AND later.sequence>e.sequence))`;
          const occupied = new Set(rows.map((row) => row.project_id));
          for (const a of yield* agentStore.listForMove) occupied.add(a.homeProjectId);
          const shell = yield* snapshots.getShellSnapshot();
          for (const p of shell.projects) if (p.assistant) occupied.add(p.id);
          return {
            phase: "options",
            destinationProjects: (yield* checkoutOptions(shell.projects)).map((option) =>
              occupied.has(option.projectId)
                ? {
                    ...option,
                    blockedReason:
                      "This Project already contains coordinator, thread or agent history.",
                  }
                : option,
            ),
          };
        }
        const { projectId, moveId, peerProjectId } = input;
        const [history] = yield* sql<{
          role: string;
          phase: string;
          peer_id: string;
          peer_project_id: string;
          returned_digest: string | null;
        }>`SELECT role, phase, peer_id, peer_project_id,
            CASE WHEN return_bundle IS NOT NULL THEN digest END AS returned_digest
          FROM project_move_receipts WHERE project_id=${projectId} AND move_id=${moveId}`;
        // A source may lose the final acknowledgement and retry after this
        // checkout accepts another move. A completed receipt can acknowledge
        // only its authenticated peer's exact return, without touching the new owner.
        if (input.action === "finishRollback" && history?.phase === "rolled-back") {
          if (
            history.role !== "target" ||
            history.peer_id !== peer ||
            history.peer_project_id !== peerProjectId ||
            history.returned_digest !== (input.returnedDigest ?? null)
          )
            return yield* refusal("The rollback acknowledgement does not match its receipt.");
          return { phase: "rolled-back" };
        }
        let r = yield* latest(projectId);
        if (history && moveId !== r?.move_id) return yield* refusal("This move was superseded.");
        if (r && r.move_id !== moveId && r.phase === "rolled-back") r = undefined;
        if (
          r &&
          (r.role !== "target" ||
            r.move_id !== moveId ||
            r.peer_id !== peer ||
            r.peer_project_id !== peerProjectId)
        )
          return yield* refusal("Another move owns this Project.");
        const key = [peer, projectId, peerProjectId, moveId];
        const outbound = archivePath(root, [...key, "return"]);
        const original = archivePath(root, [...key, "original"]);
        if (input.action === "download") {
          if (!r || (r.phase !== "active" && r.phase !== "returning"))
            return yield* refusal("No authorized return archive.");
          return {
            phase: r.phase,
            chunk: yield* io(() => readMoveChunk(outbound, input.archive, input.offset)),
          };
        }
        if (input.action === "upload") {
          if (!r || r.phase !== "preparing" || r.digest !== input.digest || !r.backup)
            return yield* refusal("No matching transfer in progress.");
          const { incomingArchive } = yield* decodeLocalBackup(r.backup);
          if (!incomingArchive) return yield* refusal("Missing transfer manifest.");
          const offset = yield* io(() =>
            incomingMove(root, key, incomingArchive).append(input.chunk),
          );
          return { phase: "preparing", offset };
        }
        // A receipt may have been fenced by an earlier server without phase guards.
        // Reverse preflight first releases a tentative return fence on the active owner.
        if (
          r &&
          !["active", "rolled-back"].includes(r.phase) &&
          !(r.phase === "checking-return" && input.action === "reversePreflight")
        )
          yield* guardManagerPhases(sql, projectId);
        const newReceipt: Receipt = {
          project_id: projectId,
          move_id: moveId,
          peer_id: peer,
          peer_project_id: peerProjectId,
          role: "target",
          phase: "staging",
          digest: null,
          backup: null,
          target_digest: null,
          requirements: null,
        };
        if (
          input.action === "preflight" ||
          input.action === "stage" ||
          input.action === "prepare"
        ) {
          if (
            input.action !== "preflight" &&
            (!input.bundle.coordinator || input.bundle.project.projectId !== peerProjectId)
          )
            return yield* refusal("The snapshot belongs to another Project.");
          if (r?.phase === "active" && input.action === "stage" && r.digest === input.digest)
            return { phase: "active", digest: input.digest };
          if (r && !["preparing", "staging"].includes(r.phase))
            return yield* refusal("This move is closed.");
          if (r && r.requirements !== (yield* encodeRequirements(input.requirements)))
            return yield* refusal("The destination verification requirements changed.");
          if (input.action === "stage") {
            yield* checkManagerForwarding(input.bundle.agents);
            if (!matchesWorkerRoutes(input.bundle, input.requirements))
              return yield* refusal("The linked agents differ from the verified placements.");
          }
          yield* checkTarget(
            projectId,
            input.requirements,
            r?.phase === "staging" ? "staged" : "destination",
          );
          if (!r) {
            if (input.action === "stage") return yield* refusal("Prepare the transfer first.");
            if (input.action === "preflight") {
              const preview = yield* data.capture(projectId);
              if (preview.coordinator || preview.threads.length || preview.agents.length)
                return yield* refusal("Choose an empty destination Project.");
              return {
                phase: "ready",
                transferVersion: 2 as const,
                digest: data.digest(preview),
                ...(input.requirements.checkoutSelection
                  ? { checkoutSelectionVerified: true as const }
                  : {}),
              };
            }
            if (input.digest !== data.digest(portable(input.bundle)))
              return yield* refusal("The transfer checksum changed.");
            const backup = yield* captureArchive(projectId, original);
            if (backup.coordinator || backup.threads.length || backup.agents.length)
              return yield* refusal("Choose an empty destination Project.");
            if (input.targetDigest !== data.digest(portable(backup)))
              return yield* refusal(
                "Destination changed after review. Roll back and review a new move.",
              );
            r = {
              ...newReceipt,
              requirements: yield* encodeRequirements(input.requirements),
              phase: "preparing",
              digest: input.digest,
              backup: yield* encodeLocalBackup({
                ...backup,
                incomingArchive: input.bundle.archive,
                localFileModes: yield* data.fileModes(projectId, backup),
              }),
            };
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* acquireProjectMoveFence(projectId, moveId);
                yield* insert(r!);
              }),
            );
          }
          if (input.action === "preflight") return { phase: "ready" };
          if (
            !r.backup ||
            r.digest !== input.digest ||
            data.digest(portable(input.bundle)) !== input.digest
          )
            return yield* refusal("The transfer checksum changed.");
          const manifest = (yield* decodeLocalBackup(r.backup)).incomingArchive;
          if (
            !manifest ||
            manifest.sha256 !== input.bundle.archive.sha256 ||
            manifest.bytes !== input.bundle.archive.bytes
          )
            return yield* refusal("The transfer manifest changed.");
          const incoming = incomingMove(root, key, manifest);
          if (input.action === "prepare")
            return { phase: "preparing", offset: yield* io(incoming.resume) };
          const read = yield* reader(yield* io(incoming.verify), input.bundle);
          if (r.phase === "preparing") {
            if (
              !r.backup ||
              data.digest(yield* data.capture(projectId)) !==
                data.digest(portable(yield* decodeBackup(r.backup)))
            )
              return yield* refusal("Destination changed during preflight.");
            yield* phase(r, "staging");
          }
          yield* data.install(
            projectId,
            moveId,
            portable(input.bundle),
            undefined,
            true,
            false,
            undefined,
            read,
          );
          if (data.digest(yield* data.capture(projectId)) !== input.digest)
            return yield* refusal("Destination verification failed.");
          return { phase: "staging", digest: input.digest };
        }
        if (!r) {
          if (input.action === "reversePreflight") return { phase: "unprepared" };
          if (input.action !== "reverse") return yield* refusal("Unknown coordinator move.");
          yield* insert({ ...newReceipt, phase: "rolled-back" });
          return { phase: "rolled-back" };
        }
        if (
          !["active", "rolled-back"].includes(r.phase) &&
          (yield* projectMoveFenceOwner(sql, projectId)) !== moveId
        )
          return yield* refusal("The destination fence cannot be confirmed.");
        if (input.action === "activationReceipt") {
          if (r.digest !== input.digest || !["staging", "active"].includes(r.phase))
            return yield* refusal("The activation receipt does not match this move.");
          return { phase: r.phase, digest: r.digest };
        }
        if (input.action === "activate") {
          if (r.digest !== input.digest || !["staging", "active"].includes(r.phase))
            return yield* refusal("The move is no longer available for activation.");
          if (r.phase === "staging") {
            if (!r.requirements) return yield* refusal("Missing destination readiness record.");
            yield* checkTarget(projectId, yield* decodeRequirements(r.requirements), "staged");
            yield* data.verifyLocalFiles(projectId, moveId);
            if (data.digest(yield* data.capture(projectId)) !== input.digest)
              return yield* refusal("Destination verification failed.");
            yield* sql.withTransaction(
              phase(r, "active").pipe(Effect.andThen(releaseProjectMoveFence(projectId, moveId))),
            );
          }
          return { phase: "active", digest: input.digest };
        }
        if (r.phase === "rolled-back") return { phase: "rolled-back" };
        if (input.action === "reversePreflight") {
          // A crash before publishing a return snapshot has transferred no
          // authority. Restore the running owner before evaluating a new proposal.
          if (r.phase === "checking-return") {
            yield* sql.withTransaction(
              phase(r, "active").pipe(Effect.andThen(releaseProjectMoveFence(projectId, moveId))),
            );
            r = { ...r, phase: "active" };
          }
          if (r.phase !== "active") return { phase: r.phase };
          const proposal = yield* Effect.result(
            Effect.gen(function* () {
              const bundle = yield* captureArchive(projectId, outbound);
              return {
                phase: "active",
                requirements: yield* requirements(
                  projectId,
                  true,
                  r?.requirements
                    ? (yield* decodeRequirements(r.requirements)).checkoutSelection
                    : undefined,
                ),
                bundle,
                digest: data.digest(portable(bundle)),
              };
            }),
          );
          return proposal._tag === "Failure"
            ? { phase: "active", detail: proposal.failure.message }
            : proposal.success;
        }
        if (input.action === "reverse") {
          if (r.phase === "active" || r.phase === "checking-return") {
            if (!input.digest || !input.requirements)
              return yield* refusal("Verify the returning Project before fencing its coordinator.");
            const reservation = yield* Effect.result(reserveProjectReturn(projectId, moveId));
            if (reservation._tag === "Failure") {
              if (r.phase === "active" && !(yield* projectMoveFenceOwner(sql, projectId)))
                return { phase: "active", detail: reservation.failure.message };
              return yield* Effect.fail(reservation.failure);
            }
            // Keep registry/file reads outside the SQLite transaction. A failed
            // capture restores the active owner, including after a race with a writer.
            const captured = yield* Effect.result(
              Effect.gen(function* () {
                const bundle = yield* captureArchive(projectId, outbound);
                const req = yield* requirements(
                  projectId,
                  true,
                  r?.requirements
                    ? (yield* decodeRequirements(r.requirements)).checkoutSelection
                    : undefined,
                );
                const digest = data.digest(portable(bundle));
                if (
                  digest !== input.digest ||
                  (yield* encodeRequirements(req)) !==
                    (yield* encodeRequirements(input.requirements!))
                )
                  return yield* refusal(
                    "The active Project changed during rollback preflight. Retry.",
                  );
                yield* data.bindReturnFiles(projectId, moveId, bundle);
                const terminal = yield* verifyWorkers(
                  reach,
                  req.workers.filter((worker) => worker.wait),
                );
                return { bundle, digest, req, terminal, encoded: yield* encodeBackup(bundle) };
              }),
            );
            if (captured._tag === "Failure") {
              yield* sql.withTransaction(
                phase(r, "active").pipe(Effect.andThen(releaseProjectMoveFence(projectId, moveId))),
              );
              return { phase: "active", detail: captured.failure.message };
            }
            const snapshot = captured.success;
            yield* rememberWorkerRoutes(
              sql,
              projectId,
              moveId,
              self,
              snapshot.bundle.agents,
              snapshot.terminal,
            );
            yield* sql`UPDATE project_move_receipts SET phase='returning', digest=${snapshot.digest},
              return_bundle=${snapshot.encoded}, requirements=${yield* encodeRequirements(snapshot.req)} WHERE project_id=${projectId} AND move_id=${moveId}`;
            return {
              phase: "returning",
              bundle: snapshot.bundle,
              digest: snapshot.digest,
              requirements: snapshot.req,
            };
          }
          if (r.phase === "returning") {
            const [stored] = yield* sql<{ return_bundle: string | null }>`
              SELECT return_bundle FROM project_move_receipts WHERE project_id=${projectId} AND move_id=${moveId}`;
            if (!stored?.return_bundle || !r.digest || !r.requirements)
              return yield* refusal("Missing recovery snapshot.");
            return {
              phase: "returning",
              bundle: yield* decodeBackup(stored.return_bundle),
              digest: r.digest,
              requirements: yield* decodeRequirements(r.requirements),
            };
          }
          if (r.phase === "preparing") {
            yield* sql.withTransaction(
              phase(r, "rolled-back").pipe(
                Effect.andThen(releaseProjectMoveFence(projectId, moveId)),
              ),
            );
            return { phase: "rolled-back" };
          }
          if (r.phase === "staging") yield* phase(r, "aborting");
          return { phase: "aborting" };
        }
        if (!["aborting", "returning", "restoring"].includes(r.phase) || !r.backup)
          return yield* refusal("Fence the destination before restoring it.");
        // The return snapshot persists through restoring. An aborted stage
        // has no return snapshot, even though its internal cleanup has a digest.
        if (
          !history ||
          (r.phase === "returning" && history.returned_digest === null) ||
          history.returned_digest !==
            ((input.action === "finishRollback" ? input.returnedDigest : undefined) ?? null)
        )
          return yield* refusal("The source has not verified this rollback checksum.");
        const {
          localFileModes,
          incomingArchive: _incomingArchive,
          ...backup
        } = yield* decodeLocalBackup(r.backup);
        const cleanupDigest =
          r.phase === "restoring" || r.phase === "returning"
            ? r.digest
            : yield* data.partialDigest(projectId, moveId);
        if (!cleanupDigest) return yield* refusal("Missing rollback checksum.");
        yield* phase(r, "restoring", cleanupDigest);
        yield* data.recover(
          projectId,
          moveId,
          portable(backup),
          localFileModes,
          cleanupDigest,
          yield* reader(original, backup),
        );
        yield* data.verifyLocalFiles(projectId, moveId);
        if (data.digest(yield* data.capture(projectId)) !== data.digest(portable(backup)))
          return yield* refusal("Destination recovery copy differs.");
        yield* sql.withTransaction(
          phase(r, "rolled-back").pipe(Effect.andThen(releaseProjectMoveFence(projectId, moveId))),
        );
        return { phase: "rolled-back" };
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(safeError)),
    );
  const step = yield* makeMoveProgress(runStep, () => NodeCrypto.randomUUID());

  const status = (r?: Receipt): Status => ({
    phase: r?.phase === "finishing-rollback" ? "rolling-back" : (r?.phase ?? "idle"),
    ownerId: r?.role === "source" && r.phase === "active" ? r.peer_id : "local",
    ready: false,
    detail:
      r?.phase === "active"
        ? "Coordinator move verified."
        : r?.phase === "rolled-back"
          ? "Original coordinator restored."
          : r
            ? "A coordinator move is in progress."
            : "Coordinator runs on this machine.",
    ...(r ? { moveId: r.move_id, destinationId: r.peer_id, incoming: r.role === "target" } : {}),
  });
  const run: Service["manage"] = (input) =>
    input.operation === "status"
      ? latest(input.projectId, true).pipe(
          Effect.map((r) => ({
            machines: [],
            coordinatorMove: { ...status(r), supportsProgress: true },
          })),
          Effect.mapError(safeError),
        )
      : serialize(
          Effect.gen(function* () {
            const report = yield* MoveReporter;
            const id = input.projectId;
            let r = yield* latest(id);
            const result = (s: Status) => ({ machines: [], coordinatorMove: s });
            if (
              r?.phase === "rolled-back" &&
              (input.operation === "move" ||
                input.operation === "preflight" ||
                input.operation === "options") &&
              r.move_id !== input.moveId
            )
              r = undefined;
            if (
              r &&
              (r.role !== "source" ||
                (input.moveId && r.move_id !== input.moveId) ||
                (input.destinationId && input.destinationId !== r.peer_id))
            )
              return yield* refusal("This request does not match the current move.");
            if (
              r &&
              (input.operation === "rollback" || input.operation === "retry") &&
              input.moveId !== r.move_id
            )
              return yield* refusal("Refresh the move receipt before continuing.");
            const destination = r?.peer_id ?? input.destinationId;
            const peer = (yield* reach.machines).find((p) => p.id === destination);
            if (!peer || peer.id === (yield* reach.self).environmentId)
              return yield* refusal("Choose a linked destination.");
            const send = (body: ProjectMoveStep) =>
              reach.call(
                peer,
                "project.moveStep",
                body,
                { threadId: "", threadTitle: "" },
                ProjectMoveReply,
                { fresh: true, timeout: Duration.minutes(2) },
              );
            const call = Effect.fnUntraced(function* (body: ProjectMoveStep) {
              let reply = yield* send(body);
              while (reply.phase === "working") {
                if (!reply.token) return yield* refusal("Missing move progress token.");
                reply = yield* send({ action: "poll", token: reply.token });
              }
              return reply;
            });
            if (!r) {
              if (!["move", "preflight", "options"].includes(input.operation))
                return yield* refusal("There is no move to recover.");
              yield* project(id);
              const linked = (yield* settings.getSettings).agentPlacement.machines[peer.id];
              if (!linked?.enabled) return yield* refusal("Enable the linked destination first.");
              if (input.operation === "options") {
                const reply = yield* call({ action: "checkoutOptions" });
                if (!reply.destinationProjects)
                  return yield* refusal(
                    "The linked machine could not list registered destination Projects.",
                  );
                return result({
                  ...status(),
                  destinationId: peer.id,
                  sourceCheckouts: yield* checkoutOptions(
                    (yield* snapshots.getShellSnapshot()).projects,
                    id,
                  ),
                  destinationProjects: reply.destinationProjects,
                });
              }
              const verification = yield* project(input.sourceCheckoutProjectId ?? id);
              const remote = (yield* machines.shell(peer.id, { fresh: true })).projects;
              const match = input.destinationProjectId
                ? { kind: "matched" as const, projectId: input.destinationProjectId }
                : matchMoveProject(verification, remote);
              if (match.kind !== "matched")
                return yield* refusal("Register an unambiguous matching destination Project.");
              const destinationProject = remote.find(
                (p) =>
                  p.id === match.projectId &&
                  p.assistant?.scope !== "global" &&
                  !p.assistant?.archivedAt,
              );
              if (
                !destinationProject ||
                !verification.repositoryIdentity ||
                !destinationProject.repositoryIdentity ||
                !moveRepositoryKey(verification.repositoryIdentity) ||
                moveRepositoryKey(destinationProject.repositoryIdentity) !==
                  moveRepositoryKey(verification.repositoryIdentity)
              )
                return yield* refusal(
                  "Select registered source and destination checkouts for the same repository.",
                );
              const selection =
                input.sourceCheckoutProjectId || input.destinationProjectId
                  ? {
                      sourceProjectId: verification.id,
                      sourceRoot: verification.workspaceRoot,
                      destinationProjectId: destinationProject.id,
                      destinationRoot: destinationProject.workspaceRoot,
                    }
                  : undefined;
              const req = yield* requirements(id, false, selection);
              if (
                req.workers.some(
                  (worker) => worker.origin.machineId !== self || worker.origin.projectId !== id,
                )
              )
                return yield* refusal(
                  "An agent already relies on another former home. Reconcile its route before moving again.",
                );
              const terminal = yield* verifyWorkers(reach, req.workers);

              const moveId = input.moveId ?? (yield* cryptoService.randomUUIDv4);
              const previous =
                yield* sql`SELECT move_id FROM project_move_receipts WHERE project_id=${id} AND move_id=${moveId}`;
              if (previous.length) return yield* refusal("Start a new move with a fresh move ID.");
              const storedBackup =
                input.operation === "preflight"
                  ? undefined
                  : yield* captureArchive(id, archivePath(root, [id, moveId, "source"]));
              const backup = storedBackup ? portable(storedBackup) : yield* data.capture(id);
              report({ step: "Checking the destination" });
              const preflight = yield* call({
                action: "preflight",
                transferVersion: 2,
                projectId: match.projectId,
                peerProjectId: id,
                moveId,
                requirements: req,
              });
              if (
                preflight.phase !== "ready" ||
                preflight.transferVersion !== 2 ||
                !preflight.digest ||
                (selection && !preflight.checkoutSelectionVerified)
              )
                return yield* refusal("Destination readiness was not verified.");
              const targetDigest = preflight.digest;
              const approvalDigest = NodeCrypto.createHash("sha256")
                .update(
                  yield* encodeApproval([
                    id,
                    peer.id,
                    match.projectId,
                    req,
                    data.digest(backup),
                    targetDigest,
                  ]),
                )
                .digest("hex");
              if (input.operation === "preflight")
                return result({
                  ...status(),
                  ready: true,
                  approvalDigest,
                  destinationId: peer.id,
                  sourceCheckoutProjectId: verification.id,
                  destinationProjectId: destinationProject.id,
                  detail: `Verified ${req.checkout.branch} at ${req.checkout.commit.slice(0, 12)} and provider access for ${req.model.model}.${req.integrations.length ? " Checked " + req.integrations.join(", ") + "." : ""} The move includes ${backup.threads.length} threads with their attachments and ${backup.project.assistant?.schedules?.length ?? 0} schedules.`,
                });
              if (!storedBackup) return yield* refusal("Missing source archive.");
              if (input.approvalDigest !== approvalDigest)
                return yield* refusal(
                  "The move proposal changed. Check the destination and approve it again.",
                );
              r = yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* acquireProjectMoveFence(id, moveId);
                  yield* acquireCheckout(id, moveId, selection);
                  const record: Receipt = {
                    project_id: id,
                    move_id: moveId,
                    peer_id: peer.id,
                    peer_project_id: match.projectId,
                    role: "source",
                    phase: "fenced",
                    digest: data.digest(backup),
                    backup: yield* encodeLocalBackup({
                      ...storedBackup,
                      localFileModes: yield* data.fileModes(id, backup),
                    }),
                    target_digest: targetDigest,
                    requirements: yield* encodeRequirements(req),
                  };
                  yield* insert(record);
                  yield* rememberWorkerRoutes(sql, id, moveId, self, backup.agents, terminal);
                  return record;
                }),
              );
            }
            const selection = r.requirements
              ? (yield* decodeRequirements(r.requirements)).checkoutSelection
              : undefined;
            if (
              (input.sourceCheckoutProjectId &&
                input.sourceCheckoutProjectId !== (selection?.sourceProjectId ?? id)) ||
              (input.destinationProjectId && input.destinationProjectId !== r.peer_project_id)
            )
              return yield* refusal("This request does not match the selected checkouts.");
            if (r.phase !== "rolled-back" && (yield* projectMoveFenceOwner(sql, id)) !== r.move_id)
              return yield* refusal("The source fence cannot be confirmed.");
            if (r.phase !== "rolled-back") yield* guardManagerPhases(sql, id);
            const binding = { projectId: r.peer_project_id, peerProjectId: id, moveId: r.move_id };
            const download = (snapshot: MoveSnapshot) =>
              Effect.gen(function* () {
                const incoming = incomingMove(
                  root,
                  [peer.id, id, binding.projectId, binding.moveId, "return"],
                  snapshot.archive,
                );
                let offset = yield* io(incoming.resume);
                while (offset < snapshot.archive.bytes) {
                  const response = yield* call({
                    ...binding,
                    action: "download",
                    archive: snapshot.archive,
                    offset,
                  });
                  const chunk = response.chunk;
                  if (!chunk || chunk.offset !== offset)
                    return yield* refusal("Unexpected return block.");
                  offset = yield* io(() => incoming.append(chunk));
                }
                return yield* reader(yield* io(incoming.verify), snapshot);
              });
            const confirmedDestinationActive = (record: Receipt) =>
              sql.withTransaction(
                phase(record, "active").pipe(
                  Effect.andThen(data.releaseReturnIdentities(id, record.move_id)),
                  Effect.andThen(releaseCheckout(id, record.move_id, selection)),
                ),
              );
            if (
              input.operation === "rollback" ||
              r.phase === "rolling-back" ||
              r.phase === "finishing-rollback"
            ) {
              if (r.phase === "rolled-back") return result(status(r));
              if (r.phase !== "finishing-rollback") {
                if (
                  r.phase !== "fenced" &&
                  r.phase !== "rolling-back" &&
                  data.digest(yield* data.captureFrozenSource(id, r.move_id)) !== r.digest
                )
                  return yield* refusal("The fenced source no longer matches its recovery copy.");
                const proposed = yield* call({ ...binding, action: "reversePreflight" });
                if (proposed.phase === "active") {
                  // A retry can discover that the target recovered its tentative
                  // fence after a crash. Persist its confirmed authority before
                  // any local readiness check can refuse the return.
                  yield* confirmedDestinationActive(r);
                  if (proposed.detail) return yield* refusal(proposed.detail);
                  if (
                    !proposed.requirements ||
                    !proposed.bundle ||
                    !proposed.digest ||
                    proposed.bundle.project.projectId !== r.peer_project_id ||
                    !proposed.bundle.coordinator ||
                    !matchesWorkerRoutes(proposed.bundle, proposed.requirements) ||
                    proposed.digest !== data.digest(portable(proposed.bundle))
                  )
                    return yield* refusal("Invalid rollback preflight snapshot.");
                  yield* checkManagerForwarding(proposed.bundle.agents);
                  if (!sameSelection(selection, proposed.requirements.checkoutSelection))
                    return yield* refusal(
                      "The rollback checkout selection differs from the approved move.",
                    );
                  yield* sql.withTransaction(
                    acquireCheckout(id, r.move_id, selection).pipe(
                      Effect.andThen(phase(r, "rolling-back")),
                    ),
                  );
                  const proposal = proposed.bundle;
                  const validated = yield* Effect.result(
                    checkTarget(id, proposed.requirements, "source", selection).pipe(
                      Effect.andThen(download(proposal)),
                      Effect.flatMap((read) =>
                        data.verifyReturn(id, binding.moveId, portable(proposal), read),
                      ),
                    ),
                  );
                  if (validated._tag === "Failure") {
                    yield* confirmedDestinationActive(r);
                    return yield* Effect.fail(validated.failure);
                  }
                } else {
                  yield* phase(r, "rolling-back");
                }
                const back = yield* call({
                  ...binding,
                  action: "reverse",
                  ...(proposed.phase === "active" && proposed.requirements && proposed.digest
                    ? { requirements: proposed.requirements, digest: proposed.digest }
                    : {}),
                });
                if (back.phase === "active") {
                  // The target explicitly confirmed that it released its tentative
                  // fence. Display its running ownership and allow a fresh rollback.
                  yield* confirmedDestinationActive(r);
                  return yield* refusal(
                    back.detail ?? "The destination is active. Review and retry rollback.",
                  );
                }
                if (back.phase === "returning") {
                  if (
                    !back.bundle ||
                    !back.requirements ||
                    !sameSelection(selection, back.requirements.checkoutSelection) ||
                    back.bundle.project.projectId !== r.peer_project_id ||
                    !back.bundle.coordinator ||
                    !matchesWorkerRoutes(back.bundle, back.requirements) ||
                    back.digest !== data.digest(portable(back.bundle))
                  )
                    return yield* refusal("The rollback snapshot checksum differs.");
                  yield* checkManagerForwarding(back.bundle.agents);
                  yield* confirmCheckout(id, r.move_id, selection);
                  yield* checkTarget(id, back.requirements, "source", selection);
                  const modes = r.backup
                    ? (yield* decodeLocalBackup(r.backup)).localFileModes
                    : undefined;
                  yield* data.recover(
                    id,
                    r.move_id,
                    portable(back.bundle),
                    modes,
                    undefined,
                    yield* download(back.bundle),
                  );
                  if (data.digest(yield* data.capture(id)) !== back.digest)
                    return yield* refusal("Source recovery verification failed.");
                } else if (!["aborting", "rolled-back"].includes(back.phase))
                  return yield* refusal("The destination fence is unconfirmed.");
                const returnedDigest = back.phase === "returning" ? (back.digest ?? null) : null;
                const recoveryRequirements = back.requirements
                  ? yield* encodeRequirements(back.requirements)
                  : r.requirements;
                yield* sql`UPDATE project_move_receipts SET phase='finishing-rollback', digest=${returnedDigest},
                  requirements=${recoveryRequirements} WHERE project_id=${id} AND move_id=${r.move_id}`;
                r = {
                  ...r,
                  phase: "finishing-rollback",
                  digest: returnedDigest,
                  requirements: recoveryRequirements,
                };
              }
              // A restart can separate recovery from retirement. Verify both
              // before asking the peer to retire and before releasing our fence.
              const recovered = r;
              const verifyRecovered = Effect.gen(function* () {
                if (recovered.digest) {
                  yield* confirmCheckout(id, recovered.move_id, selection);
                  if (
                    !recovered.requirements ||
                    data.digest(yield* data.capture(id)) !== recovered.digest
                  )
                    return yield* refusal("Source recovery verification failed.");
                  yield* data.verifyLocalFiles(id, recovered.move_id);
                  yield* checkTarget(
                    id,
                    yield* decodeRequirements(recovered.requirements),
                    "source",
                    selection,
                  );
                }
              });
              yield* verifyRecovered;
              if (
                (yield* call({
                  ...binding,
                  action: "finishRollback",
                  ...(r.digest ? { returnedDigest: r.digest } : {}),
                })).phase !== "rolled-back"
              )
                return yield* refusal("Destination recovery is pending.");
              yield* verifyRecovered;
              yield* sql.withTransaction(
                phase(r, "rolled-back").pipe(
                  Effect.andThen(releaseCheckout(id, r.move_id, selection)),
                  Effect.andThen(releaseProjectMoveFence(id, r.move_id)),
                ),
              );
              return result(status({ ...r, phase: "rolled-back" }));
            }
            if (r.phase === "active" || r.phase === "rolled-back") return result(status(r));
            if (!["retry", "move"].includes(input.operation) || !r.digest || !r.backup)
              return yield* refusal("Resume the current coordinator move.");
            // Only read the authenticated receipt here. A lost acknowledgement
            // can leave our frozen worker snapshot older than the active owner.
            if (r.phase === "staging") {
              const receipt = yield* call({
                ...binding,
                action: "activationReceipt",
                digest: r.digest,
              });
              if (receipt.digest !== r.digest || !["active", "staging"].includes(receipt.phase))
                return yield* refusal("Destination activation is unconfirmed.");
              if (receipt.phase === "active") {
                yield* sql.withTransaction(
                  phase(r, "active").pipe(
                    Effect.andThen(releaseCheckout(id, r.move_id, selection)),
                  ),
                );
                return result(status({ ...r, phase: "active" }));
              }
            }
            const bundle = yield* decodeBackup(r.backup);
            yield* confirmCheckout(id, r.move_id, selection);
            if (
              !r.requirements ||
              (yield* encodeRequirements(yield* requirements(id, false, selection))) !==
                r.requirements
            )
              return yield* refusal(
                "The source checkout, provider or required integrations changed after approval.",
              );
            if (r.phase === "fenced") {
              if (!r.target_digest || !r.requirements)
                return yield* refusal("Missing destination preflight checksum.");
              if (data.digest(yield* data.capture(id)) !== r.digest)
                return yield* refusal("Source changed after fencing.");
              const request = {
                ...binding,
                targetDigest: r.target_digest,
                requirements: yield* decodeRequirements(r.requirements),
                bundle,
                digest: r.digest,
              };
              const prepared = yield* call({ ...request, action: "prepare" });
              let offset = prepared.offset;
              if (
                prepared.phase !== "preparing" ||
                offset === undefined ||
                offset < 0 ||
                offset > bundle.archive.bytes
              )
                return yield* refusal("Destination transfer cursor is invalid.");
              const path = archivePath(root, [id, binding.moveId, "source"]);
              while (offset < bundle.archive.bytes) {
                report({
                  step: "Transferring archive bytes",
                  completed: offset,
                  total: bundle.archive.bytes,
                });
                const position: number = offset;
                const chunk = yield* io(() => readMoveChunk(path, bundle.archive, position));
                const ack = yield* call({
                  ...binding,
                  action: "upload",
                  digest: request.digest,
                  chunk,
                });
                if (
                  ack.phase !== "preparing" ||
                  ack.offset !== position + Buffer.byteLength(chunk.bytes, "base64")
                )
                  return yield* refusal("Destination did not acknowledge the transfer block.");
                offset = ack.offset;
              }
              report({ step: "Verifying the destination archive" });
              const staged = yield* call({ ...request, action: "stage" });
              if (staged.phase !== "staging" || staged.digest !== r.digest)
                return yield* refusal("Destination staging is unverified.");
              yield* phase(r, "staging");
            }
            yield* data.verifyLocalFiles(id, r.move_id);
            if (data.digest(yield* data.capture(id)) !== r.digest)
              return yield* refusal("Source changed before ownership was confirmed.");
            if (
              (yield* encodeRequirements(yield* requirements(id, false, selection))) !==
              r.requirements
            )
              return yield* refusal("The selected source checkout changed before activation.");
            yield* bindWorkerReturns(reach, (yield* decodeRequirements(r.requirements)).workers, {
              destination: peer.id,
              target: binding.projectId,
              moveId: binding.moveId,
            });
            report({ step: "Confirming coordinator ownership" });
            const activated = yield* call({ ...binding, action: "activate", digest: r.digest });
            if (activated.phase !== "active" || activated.digest !== r.digest)
              return yield* refusal("Destination activation is unconfirmed.");
            yield* sql.withTransaction(
              phase(r, "active").pipe(Effect.andThen(releaseCheckout(id, r.move_id, selection))),
            );
            return result(status({ ...r, phase: "active" }));
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(safeError)),
        );
  const manage = yield* makeSourceProgress(run);
  return { manage, step } satisfies Service;
});
export const ProjectCoordinatorMoveLive = Layer.effect(
  ProjectCoordinatorMove,
  makeProjectCoordinatorMove,
).pipe(Layer.provide(ProjectionProjectRepositoryLive));
