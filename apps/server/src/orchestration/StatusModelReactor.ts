import * as NodeCrypto from "node:crypto";
import { CommandId, type ProjectId, type OrchestrationEvent } from "@cp/contracts";
import { resolveProjectSettings } from "@cp/shared/projectSettings";
import { Context, DateTime, Effect, Layer, Option, Schema, Stream, type Scope } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeStatusSessions, statusSelection } from "../textGeneration/StatusSessions.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import {
  affectedRows,
  acceptsEvidence,
  remoteStatusChanges,
  parseChanges,
  statusInstructions,
  statusQueue,
  statusTrigger,
  type Evidence,
} from "./statusModel.ts";
import { setStatusUpdating } from "../statusLive.ts";
import { withProjectWriter } from "../reach/projectMoveFence.ts";

export const StatusModelReactor = Context.Reference<Effect.Effect<void, never, Scope.Scope>>(
  "cp/StatusModelReactor",
  { defaultValue: () => Effect.void },
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const notes = new Map<ProjectId, Map<string, string>>();
export function clarifyStatus(project: ProjectId, id: string, text: string) {
  const rows = notes.get(project) ?? new Map<string, string>();
  rows.set(id, text);
  notes.set(project, rows);
}
export const layer = Layer.effect(
  StatusModelReactor,
  Effect.gen(function* () {
    const commands = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const registry = yield* ProviderInstanceRegistry;
    const settings = yield* ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const board = Effect.fnUntraced(function* (id: ProjectId) {
      const p = Option.getOrUndefined(yield* snapshots.getProjectShellById(id));
      if (!p?.assistant || p.assistant.scope || p.assistant.retiredAt || p.assistant.archivedAt)
        return;
      if ((yield* sql`SELECT 1 FROM project_move_fences WHERE project_id=${id}`).length) return;
      return {
        owner: p.assistant.coordinatorThreadId,
        rows: p.assistant.statuses ?? [],
        agents: p.remoteAgents ?? [],
      };
    });
    return Effect.gen(function* () {
      const sessions = yield* makeStatusSessions;
      const corrections = new Map<ProjectId, Map<string, string>>();

      const seen = new Map<string, string>();
      const resolve = Effect.fnUntraced(function* (id: ProjectId) {
        const config = resolveProjectSettings(yield* settings.getSettings, id).settings;
        const instances = yield* registry.listInstances;
        const providers = yield* Effect.forEach(instances, (p) => p.snapshot.getSnapshot);
        const selection = statusSelection(config, providers);
        const instance = instances.find((i) => i.instanceId === selection?.instanceId);
        if (!selection || !instance?.enabled) return yield* Effect.fail("Unavailable");
        const auth = providers.find((p) => p.instanceId === selection.instanceId)?.auth;
        return {
          instance,
          selection,
          key: encode([selection, auth, instance.continuationIdentity]),
          account: encode([auth, instance.continuationIdentity]),
        };
      });
      const run = Effect.fnUntraced(function* (id: ProjectId, events: readonly Evidence[]) {
        const current = yield* board(id);
        if (!current) return;
        const { instance, selection, key, account } = yield* resolve(id);
        const rows = current.rows.filter((r) => !r.scheduleId && !r.dismissedAt);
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
            clarification: notes.get(id)?.get(r.id),
          })),
          events,
        });
        const result = yield* sessions.generate(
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
        );
        const { changes } = yield* parseChanges(result);
        if (!changes.length) return;
        const after = yield* resolve(id);
        if (after.instance !== instance || after.key !== key) return;
        const touched = new Set<string>();
        for (const change of changes) {
          if (touched.has(change.id)) continue;
          touched.add(change.id);
          const before = rows.find((r) => r.id === change.id);
          const previous = latest.get(change.id);
          const corrected =
            corrections.get(id)?.get(change.id) ??
            (previous && previous.actor !== "status-model"
              ? DateTime.formatIso(DateTime.makeUnsafe(previous.at_ms))
              : undefined);
          if (!acceptsEvidence(change.id, corrected, events)) continue;
          if (
            (before?.decision && !before.decision.answeredAt) ||
            before?.questions?.some((q) => !q.answeredAt) ||
            before?.kind === "your-move"
          )
            continue;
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
            fresh.owner !== current.owner ||
            fresh.rows.find((r) => r.id === change.id)?.updatedAt !== before?.updatedAt
          )
            continue;
          const revision = { expectedRevision: before?.updatedAt ?? null };
          yield* withProjectWriter(
            sql,
            id,
            commands.dispatch({
              type: "project.status.set",
              projectId: id,
              actor: "status-model",
              ...revision,
              commandId: CommandId.make("status-model:" + NodeCrypto.randomUUID()),
              createdAt: DateTime.formatIso(yield* DateTime.now),
              change: { kind: "upsert", ...change },
            }),
            "status",
          );
        }
      }, Effect.timeout("90 seconds"));
      const enqueue = statusQueue(
        (id, batch) => run(id, batch).pipe(Effect.onError(() => sessions.forget(id))),
        setStatusUpdating,
      );
      const scope = yield* Effect.scope;
      const changedAgents = remoteStatusChanges();
      const processEvent = Effect.fnUntraced(function* (event: OrchestrationEvent) {
        if (event.metadata.historyImport) return;
        if (
          event.type === "project.meta-updated" &&
          event.commandId?.startsWith("remote-status:")
        ) {
          const id = event.payload.projectId;
          const current = yield* board(id);
          if (!current) return;
          for (const agent of changedAgents(id, current.agents)) {
            const ids = affectedRows(
              current.rows,
              [agent.threadId, ...(agent.createdByThreadId ? [agent.createdByThreadId] : [])],
              agent.title,
            );
            const work = enqueue(id, {
              ids,
              from: agent.threadId,
              text: agent.title + " " + agent.state + " " + agent.phase,
              at: event.occurredAt,
            });
            if (work) yield* Effect.forkIn(work, scope);
          }
          return;
        }
        if (event.type === "project.status-updated") {
          const { projectId, statusId, status } = event.payload;
          if (event.commandId?.startsWith("mcp-status:")) {
            const edits = corrections.get(projectId) ?? new Map<string, string>();
            edits.set(statusId, status?.updatedAt ?? event.occurredAt);
            corrections.set(projectId, edits);
            if (!status) notes.get(projectId)?.delete(statusId);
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
        const threads = [
          thread.id,
          ...(thread.createdByThreadId ? [thread.createdByThreadId] : []),
          ...(trigger.agent ? [trigger.agent] : []),
        ];
        const ids = affectedRows(current.rows, threads, text);
        if (event.type === "thread.message-sent")
          for (const row of current.rows)
            if (
              row.questions?.some((q) => q.answerMessageId === event.payload.messageId) ||
              row.decision?.answerMessageId === event.payload.messageId
            )
              ids.push(row.id);
        const work = enqueue(id, {
          ids,
          from: trigger.agent ?? thread.title,
          text: text.slice(-12000),
          at: event.occurredAt,
        });
        if (work) yield* Effect.forkIn(work, scope);
      });
      yield* Effect.forkScoped(
        commands.streamDomainEvents.pipe(
          Stream.runForEach((e) => processEvent(e).pipe(Effect.ignoreCause)),
        ),
        { startImmediately: true },
      );
      yield* Effect.forkScoped(
        Effect.forever(Effect.sleep("5 seconds").pipe(Effect.andThen(sessions.expire()))),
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
      );
      yield* Effect.forkScoped(
        registry.streamChanges.pipe(Stream.runForEach(() => sessions.reset)),
      );
    });
  }),
);
