import * as NodeCrypto from "node:crypto";
import { CommandId, ProjectId, type ThreadId, type OrchestrationEvent } from "@cp/contracts";
import { resolveProjectSettings } from "@cp/shared/projectSettings";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
  Stream,
  type Scope,
} from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makeStatusSessions,
  statusBlocked,
  statusProviderName,
  statusSelection,
} from "../textGeneration/StatusSessions.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import {
  localStatusOwner,
  statusEventGate,
  statusCorrections,
  statusClarifications,
  affectedRows,
  acceptsEvidence,
  remoteStatusChanges,
  parseChanges,
  validatedChanges,
  statusInstructions,
  statusQueue,
  statusWrite,
  statusTrigger,
  usableEvidence,
  type Evidence,
} from "./statusModel.ts";
import {
  statusModelHealth,
  statusPausedText,
  statusProblem,
  StatusUpdateInterrupted,
} from "./statusModelHealth.ts";
import { setStatusPaused, setStatusUpdating } from "../statusLive.ts";
import { makeStatusPlacements, projectRemoteAgent } from "../agentMachines/statusPlacements.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";

export const StatusModelReactor = Context.Reference<Effect.Effect<void, never, Scope.Scope>>(
  "cp/StatusModelReactor",
  { defaultValue: () => Effect.void },
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const notes = statusClarifications();
export const clarifyStatus = notes.set;
function withStatusOwner<A, E, R>(
  sql: SqlClient.SqlClient,
  id: ProjectId,
  owner: ThreadId,
  key: string,
  work: Effect.Effect<A, E, R>,
) {
  return withProjectWriter(
    sql,
    id,
    Effect.gen(function* () {
      if ((yield* localStatusOwner(sql, id, owner)) === key) return yield* work;
    }),
    "status",
  );
}

export const layer = Layer.effect(
  StatusModelReactor,
  Effect.gen(function* () {
    const commands = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const registry = yield* ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment;
    const board = Effect.fnUntraced(function* (id: ProjectId) {
      const p = Option.getOrUndefined(yield* snapshots.getProjectShellById(id));
      if (!p?.assistant || p.assistant.scope || p.assistant.retiredAt || p.assistant.archivedAt)
        return;
      const ownerKey = yield* localStatusOwner(sql, id, p.assistant.coordinatorThreadId);
      if (!ownerKey) return;
      return {
        ownerKey,
        owner: p.assistant.coordinatorThreadId,
        rows: p.assistant.statuses ?? [],
        agents: p.remoteAgents ?? [],
      };
    });
    return Effect.gen(function* () {
      const sessions = yield* makeStatusSessions;
      const readCorrections = statusCorrections(sql);

      const seen = new Map<string, string>();
      const resolve = Effect.fnUntraced(function* (id: ProjectId) {
        const config = resolveProjectSettings(yield* settings.getSettings, id).settings;
        const instances = yield* registry.listInstances;
        const providers = yield* Effect.forEach(instances, (p) => p.snapshot.getSnapshot);
        const selection = statusSelection(config, providers);
        const instance = instances.find((i) => i.instanceId === selection?.instanceId);
        if (!selection || !instance?.enabled) return yield* statusBlocked(config, providers);
        const provider = providers.find((p) => p.instanceId === selection.instanceId);
        const auth = provider?.auth;
        return {
          instance,
          name: statusProviderName({
            driver: instance.driverKind,
            displayName: provider?.displayName ?? instance.displayName,
          }),
          selection,
          key: encode([selection, auth, instance.continuationIdentity]),
          account: encode([auth, instance.continuationIdentity]),
        };
      });
      const scope = yield* Effect.scope;
      const health = statusModelHealth(setStatusPaused);
      const attempts = new Map<ProjectId, { key: string; name?: string | undefined }>();
      const resolveKey = (id: ProjectId) =>
        resolve(id).pipe(
          Effect.map(({ key, name }) => ({ key, name, blocked: false })),
          Effect.catchTag("StatusModelBlocked", (e) =>
            Effect.succeed({
              key: encode([e.problem, e.provider]),
              name: e.provider,
              blocked: true,
            }),
          ),
        );
      const update = Effect.fn("StatusModelReactor.update")(function* (
        id: ProjectId,
        batch: readonly Evidence[],
        superseded: (row: string) => boolean,
      ) {
        const current = yield* board(id);
        if (!current) {
          yield* sessions.forget(id);
          return "skipped";
        }
        const events = batch.filter((e) => e.ownerKey === current.ownerKey);
        const rows = current.rows.filter((r) => !r.scheduleId && !r.dismissedAt);
        // Most events only say that a turn ended. Asking about them costs a
        // request and can never change a line.
        if (!usableEvidence(rows, events).size) return "skipped";
        attempts.set(id, yield* resolveKey(id));
        const { instance, selection, key, account } = yield* resolve(id);
        yield* Effect.annotateCurrentSpan({
          "status.provider": instance.driverKind,
          "status.model": selection.model,
          "status.events": events.length,
        });
        const corrections = yield* readCorrections(id);
        const history = yield* sql<{
          status_id: string;
          actor: string;
          text: string;
          at_ms: number;
        }>`
          SELECT u.status_id,u.actor,u.text,u.at_ms FROM projection_status_updates u
          WHERE u.project_id=${id} AND u.sequence=(SELECT MAX(sequence) FROM projection_status_updates
          WHERE project_id=u.project_id AND status_id=u.status_id)`;
        const latest = new Map(history.map((row) => [row.status_id, row]));
        const prompt = encode({
          board: rows.map((r) => ({
            ...r,
            latest: latest.get(r.id)?.text,
            clarification: notes.get(id, r.id, corrections.get(r.id)?.command_id),
          })),
          events: events.map(({ ids, from, text, at, turnOnly }) => ({
            ids,
            from,
            text,
            at,
            ...(turnOnly ? { turnOnly: true } : {}),
          })),
        });
        const result = yield* withStatusOwner(
          sql,
          id,
          current.owner,
          current.ownerKey,
          sessions.generate(
            id,
            instance,
            key,
            {
              modelSelection: {
                ...selection,
                options: [
                  {
                    id: instance.driverKind === "claudeAgent" ? "effort" : "reasoningEffort",
                    value: "low",
                  },
                ],
              },
              prompt,
              instructions: statusInstructions,
            },
            account,
            current.ownerKey,
            Effect.gen(function* () {
              if ((yield* localStatusOwner(sql, id, current.owner)) !== current.ownerKey)
                return false;
              const latest = yield* resolve(id);
              return latest.instance === instance && latest.key === key;
            }).pipe(Effect.orElseSucceed(() => false)),
          ),
        );
        if (
          result === undefined ||
          (yield* localStatusOwner(sql, id, current.owner)) !== current.ownerKey
        ) {
          yield* sessions.forget(id);
          return "skipped";
        }
        const after = yield* resolve(id);
        if (after.instance !== instance || after.key !== key)
          return yield* new StatusUpdateInterrupted({ reason: "The status model changed" });
        const proposed = (yield* parseChanges(result)).changes;
        const changes = validatedChanges(rows, events, proposed);
        yield* Effect.annotateCurrentSpan({
          "status.proposed": proposed.length,
          "status.usable": changes.length,
        });
        let written = 0;
        for (const change of changes) {
          const before = rows.find((r) => r.id === change.id);
          const previous = latest.get(change.id);
          const corrected =
            corrections.get(change.id)?.occurred_at ??
            (previous && previous.actor !== "status-model"
              ? DateTime.formatIso(DateTime.makeUnsafe(previous.at_ms))
              : undefined);
          if (!acceptsEvidence(change.id, corrected, events)) continue;
          const write = statusWrite(before, change, previous?.text);
          if (!write) continue;
          if (
            before &&
            before.title === change.title &&
            before.summary === change.summary &&
            before.kind === change.statusKind &&
            before.waitingOn === change.waitingOn &&
            before.signal === change.signal &&
            (!change.outcomes || encode(change.outcomes) === encode(before.outcomes)) &&
            previous?.text === change.update
          )
            continue;
          const fresh = yield* board(id);
          if (
            !fresh ||
            fresh.ownerKey !== current.ownerKey ||
            fresh.rows.find((r) => r.id === change.id)?.updatedAt !== before?.updatedAt
          )
            continue;

          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* withStatusOwner(
            sql,
            id,
            current.owner,
            current.ownerKey,
            Effect.suspend(() =>
              superseded(change.id)
                ? Effect.void
                : (written++, commands)
                    .dispatch({
                      type: "project.status.set",
                      projectId: id,
                      actor: "status-model",
                      ...write,
                      commandId: CommandId.make("status-model:" + NodeCrypto.randomUUID()),
                      createdAt,
                    })
                    .pipe(Effect.asVoid),
            ),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new StatusUpdateInterrupted({ reason: "The line could not be saved", cause }),
            ),
          );
        }
        yield* Effect.annotateCurrentSpan({ "status.written": written });
        return "answered";
      }, Effect.timeout("90 seconds"));
      const run = (
        id: ProjectId,
        batch: readonly Evidence[],
        superseded: (row: string) => boolean,
      ) =>
        update(id, batch, superseded).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome === "answered") health.clear(id);
            }),
          ),
          Effect.onError((cause) =>
            Effect.gen(function* () {
              yield* sessions.forget(id);
              if (Cause.hasInterruptsOnly(cause)) return;
              const problem = statusProblem(cause);
              const tried = attempts.get(id);
              const name = tried?.name;
              const { label } = yield* environment.getDescriptor;
              health.failed(
                id,
                yield* Clock.currentTimeMillis,
                tried?.key,
                problem,
                problem && name ? statusPausedText(problem, name, label) : undefined,
              );
            }),
          ),
          Effect.ensuring(Effect.sync(() => attempts.delete(id))),
        );
      const { enqueue, ...queue } = statusQueue(run, setStatusUpdating);
      // A failing provider can recover without a word: an allowance renews, or
      // someone signs in. What was reported meanwhile is still waiting.
      const retryFailed = Effect.fnUntraced(function* (id: ProjectId) {
        if (queue.active(id)) return;
        if (!(yield* board(id))) return health.clear(id);
        const { key, blocked } = yield* resolveKey(id);
        if (!queue.held(id)) {
          if (!blocked) health.clear(id);
          return;
        }
        if (!health.due(id, yield* Clock.currentTimeMillis, key)) return;
        const work = queue.retry(id);
        if (work) yield* Effect.forkIn(work, scope);
      });
      // Read the synchronous placement registry before subscribing. A projected
      // shell fetched afterwards can already include a buffered completion.
      const readPlacements = yield* makeStatusPlacements;
      const baseline = yield* commands.latestSequence;
      const placements = yield* readPlacements.pipe(Effect.option);
      const live = yield* commands.subscribeDomainEvents;
      const gap = (yield* commands.latestSequence) - baseline;
      const accept = statusEventGate(baseline);
      const events =
        gap > 0
          ? Stream.concat(
              commands.readEvents(baseline, gap).pipe(Stream.catch(() => Stream.empty)),
              live,
            )
          : live;
      const groups = Map.groupBy(
        Option.getOrElse(placements, () => []),
        (r) => r.homeProjectId,
      );
      const changedAgents = remoteStatusChanges(
        Array.from(groups, ([id, records]) => ({
          id: ProjectId.make(id),
          remoteAgents: records.map(projectRemoteAgent),
        })),
        Option.isSome(placements),
      );
      const processEvent = Effect.fnUntraced(function* (event: OrchestrationEvent) {
        if (!accept(event)) return;
        if (
          event.type === "project.deleted" ||
          (event.type === "project.meta-updated" && event.payload.assistant !== undefined)
        ) {
          const id = event.payload.projectId;
          const next = event.type === "project.deleted" ? undefined : yield* board(id);
          if (!next || (sessions.owner(id) && sessions.owner(id) !== next.ownerKey)) {
            notes.clear(id);
            health.clear(id);
            yield* sessions.forget(id);
          }
        }
        if (
          event.type === "project.meta-updated" &&
          event.commandId?.startsWith("remote-status:")
        ) {
          const id = event.payload.projectId;
          const current = yield* board(id);
          if (!current) return;
          for (const agent of changedAgents(id, current.agents)) {
            const ids = affectedRows(current.rows, [agent.threadId], agent.title);
            const work = enqueue(id, {
              ownerKey: current.ownerKey,
              ids,
              from: agent.threadId,
              turnOnly:
                agent.state === "settled" || agent.phase === "idle" || agent.phase === "completed",
              text: agent.title + " " + agent.state + " " + agent.phase,
              at: event.occurredAt,
            });
            if (work) yield* Effect.forkIn(work, scope);
          }
          return;
        }
        const trigger = statusTrigger(event);
        if (!trigger) return;
        const thread = Option.getOrUndefined(yield* snapshots.getThreadShellById(trigger.thread));
        if (!thread) return;
        const id = thread.projectId;
        const current = yield* board(id);
        if (!current || (!thread.createdByThreadId && current.owner !== thread.id)) return;
        if (
          trigger.agent &&
          event.type === "thread.message-sent" &&
          event.payload.messageId.startsWith("cp-push:")
        )
          changedAgents(id, current.agents, trigger.agent);
        let text = trigger.text;
        if (trigger.terminal) {
          const turn = thread.latestTurn;
          if (!turn && text === "ready") return;
          const key = encode([turn?.turnId, text]);
          if (seen.get(thread.id) === key) return;
          seen.set(thread.id, key);
          if (turn?.assistantMessageId) {
            const [msg] = yield* sql<{
              text: string;
            }>`SELECT text FROM projection_thread_messages WHERE thread_id=${thread.id} AND message_id=${turn.assistantMessageId} AND role='assistant' AND is_streaming=0`;
            if (msg) text += " " + msg.text;
          }
        }
        const threads = [trigger.agent ?? thread.id];
        const ids = affectedRows(current.rows, threads, text);
        if (event.type === "thread.message-sent")
          for (const row of current.rows)
            if (
              row.questions?.some((q) => q.answerMessageId === event.payload.messageId) ||
              row.decision?.answerMessageId === event.payload.messageId
            )
              ids.push(row.id);
        const work = enqueue(id, {
          ownerKey: current.ownerKey,
          ids,
          turnOnly: trigger.terminal === true && text === "ready",
          from: trigger.agent ?? thread.title,
          text: text.slice(-12000),
          truncated: text.length > 12000,
          at: event.occurredAt,
        });
        if (work) yield* Effect.forkIn(work, scope);
      });
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.sleep("5 seconds").pipe(
            Effect.andThen(sessions.expire()),
            Effect.andThen(
              Effect.suspend(() =>
                Effect.forEach(health.waiting(), (id) => retryFailed(id).pipe(Effect.ignoreCause), {
                  discard: true,
                }),
              ),
            ),
          ),
        ),
      );
      yield* Effect.forkScoped(
        settings.streamChanges.pipe(
          Stream.runForEach(() =>
            Effect.forEach(
              sessions.projects(),
              (id) =>
                resolve(id).pipe(
                  Effect.flatMap(({ key }) => sessions.invalidate(id, key)),
                  Effect.catch(() => sessions.forget(id)),
                ),
              { discard: true },
            ),
          ),
        ),
        { startImmediately: true },
      );
      yield* Effect.forkScoped(
        registry.streamChanges.pipe(Stream.runForEach(() => sessions.reset)),
        { startImmediately: true },
      );
      yield* Effect.forkScoped(
        events.pipe(Stream.runForEach((e) => processEvent(e).pipe(Effect.ignoreCause))),
        { startImmediately: true },
      );
    });
  }),
);
