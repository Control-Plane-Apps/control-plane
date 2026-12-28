/**
 * Collects answers to the Assistant's asks of coordinators on linked servers.
 * The callee keeps each answer as an activity under the push id the local
 * reactor would use; this polls each machine with open asks, appends every
 * answer into the Assistant with that same id (receipts make it idempotent)
 * and nudges the reactor to start it. Open asks live in `reach-requests.json`
 * so a restart loses none. It also reports what became of messages whose tool
 * call ended without an answer. Fork-owned; see
 * docs/internals/assistant-cross-server-reach.md.
 *
 * @module ReachBridge
 */
import { CommandId, MessageId, ThreadId } from "@cp/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import * as ServerConfig from "../config.ts";
import { AgentCompletionReactor } from "../orchestration/AgentCompletionReactor.ts";
import { agentPushId } from "../orchestration/agentProtocol.ts";
import { mayBeRepeated, reportReachSend } from "../orchestration/cutSends.ts";
import { writeDeliveryReport } from "../orchestration/deliveryReport.ts";
import { isOrchestrationCommandRejection } from "../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { forkParked } from "../serverActivation.ts";
import { Reach, type SendOutcome } from "./Reach.ts";
import { type OpenSend, reachSentId } from "./reachOutbox.ts";
import { AskResult, isUnconfirmedAnswer, ResultsResult } from "./reachProtocol.ts";

export const REACH_BRIDGE_INTERVAL = Duration.seconds(5);
const BACKOFF_MAX_MS = 60_000;
/** An ask whose machine has not answered for this long gets one "no answer" note and is dropped. */
export const REACH_ASK_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export const ReachAskRecord = Schema.Struct({
  machineId: Schema.String,
  machineLabel: Schema.String,
  coordinatorThreadId: Schema.String,
  coordinatorTitle: Schema.String,
  /** The request's message id on the callee. */
  messageId: Schema.String,
  /** The Assistant thread here the answer goes to. */
  replyTo: Schema.String,
  askedAt: Schema.String,
});
export type ReachAskRecord = typeof ReachAskRecord.Type;

const StoreFileJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), asks: Schema.Array(ReachAskRecord) }),
);
const decodeStoreFile = Schema.decodeUnknownOption(StoreFileJson);
const encodeStoreFile = Schema.encodeSync(StoreFileJson);

export interface ReachBridgeShape {
  readonly track: (record: ReachAskRecord) => Effect.Effect<void>;
  readonly open: Effect.Effect<ReadonlyArray<ReachAskRecord>>;
  /** Stops waiting for answers owed to a thread, as when the Assistant moves away. */
  readonly dropFor: (replyTo: string) => Effect.Effect<void>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** One pass over every machine with open asks. Exposed for tests. */
  readonly pollOnce: Effect.Effect<void>;
}

/** A reference whose default tracks nothing, for code and tests that never link a machine. */
export const ReachBridge = Context.Reference<ReachBridgeShape>("cp/reach/ReachBridge", {
  defaultValue: () => ({
    track: () => Effect.void,
    dropFor: () => Effect.void,
    open: Effect.succeed([]),
    start: () => Effect.void,
    pollOnce: Effect.void,
  }),
});

const decodeAsk = Schema.decodeUnknownOption(AskResult);

/** An ask that arrived, as the bridge waits for its answer. */
export const askRecord = (
  machine: { readonly id: string; readonly label: string },
  answer: AskResult,
  replyTo: string,
  askedAt: string,
): ReachAskRecord => ({
  machineId: machine.id,
  machineLabel: machine.label,
  coordinatorThreadId: answer.coordinatorThreadId,
  coordinatorTitle: answer.title,
  messageId: answer.messageId,
  replyTo,
  askedAt,
});

/** What an operation that was no message answered, such as the id of the agent it created. */
const answerText = (outcome: SendOutcome) => {
  if (outcome.kind !== "delivered") return "";
  const text = JSON.stringify(outcome.result ?? null);
  return ` It answered: ${text.length > 2000 ? `${text.slice(0, 2000)}...` : text}`;
};

const keyOf = (record: Pick<ReachAskRecord, "coordinatorThreadId" | "messageId">) =>
  agentPushId(record.coordinatorThreadId, record.messageId);

export const makeReachBridge = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const reach = yield* Reach;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const reactor = yield* AgentCompletionReactor;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = `${config.stateDir}/reach-requests.json`;
  const lock = yield* Semaphore.make(1);
  let cache: Array<ReachAskRecord> | null = null;
  const nextPollAt = new Map<string, number>();
  const failures = new Map<string, number>();

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const load = Effect.gen(function* () {
    if (cache !== null) return cache;
    const exists = yield* fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      cache = [];
      return cache;
    }
    const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const decoded = decodeStoreFile(raw);
    if (Option.isNone(decoded)) {
      yield* Effect.logWarning("reach-requests.json could not be read; starting empty", {
        filePath,
      });
      yield* fileSystem.rename(filePath, `${filePath}.unreadable`).pipe(Effect.ignore);
      cache = [];
      return cache;
    }
    cache = [...decoded.value.asks];
    return cache;
  });

  const persist = (next: ReadonlyArray<ReachAskRecord>) =>
    writeFileStringAtomically({
      filePath,
      contents: encodeStoreFile({ version: 1, asks: next }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.tap(() => Effect.sync(() => void (cache = [...next]))),
    );
  const notWritten = (cause: unknown) =>
    Effect.logWarning("reach-requests.json not written", { cause: String(cause) });

  const open = lock.withPermits(1)(load.pipe(Effect.map((records) => [...records])));

  const trackSaved = (record: ReachAskRecord) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const records = yield* load;
        if (records.some((entry) => keyOf(entry) === keyOf(record))) return;
        yield* persist([...records, record]);
      }),
    );
  const track = (record: ReachAskRecord) =>
    trackSaved(record).pipe(
      // Still answered while this server runs, and saved with the next change.
      Effect.catch((cause) =>
        notWritten(cause).pipe(
          Effect.andThen(Effect.sync(() => void (cache = [...(cache ?? []), record]))),
        ),
      ),
    );

  const drop = (keys: ReadonlySet<string>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const records = yield* load;
        const next = records.filter((entry) => !keys.has(keyOf(entry)));
        if (next.length !== records.length) yield* persist(next).pipe(Effect.catch(notWritten));
      }),
    );

  /** Appends one answer into the Assistant. Idempotent: the push id is the command id. */
  const deliver = (record: ReachAskRecord, id: string, text: string, title: string) =>
    Effect.gen(function* () {
      const recipient = yield* snapshots.getThreadShellById(ThreadId.make(record.replyTo)).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (recipient === undefined || recipient.archivedAt != null) {
        yield* Effect.logWarning("reach answer has no live Assistant to go to", {
          replyTo: record.replyTo,
        });
        return;
      }
      yield* engine
        .dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make(id),
          threadId: recipient.id,
          message: {
            messageId: MessageId.make(id),
            text,
            attachments: [],
            source: {
              kind: "agent",
              threadId: ThreadId.make(record.coordinatorThreadId),
              threadTitle: `${title} (on ${record.machineLabel})`,
            },
          },
          createdAt: yield* nowIso,
        })
        .pipe(
          Effect.catchIf(isOrchestrationCommandRejection, (error) =>
            Effect.logWarning("reach answer append rejected", { id, detail: error.message }),
          ),
        );
      yield* reactor.enqueueProject(recipient.projectId);
    });

  const pollMachine = (machineId: string, records: ReadonlyArray<ReachAskRecord>) =>
    Effect.gen(function* () {
      const first = records[0]!;
      const machine = { id: machineId, label: first.machineLabel };
      const outcome = yield* reach
        .call(
          machine,
          "results",
          {
            requests: records.map((record) => ({
              threadId: record.coordinatorThreadId,
              messageId: record.messageId,
            })),
          },
          { threadId: first.replyTo, threadTitle: "Assistant" },
          ResultsResult,
        )
        .pipe(Effect.result);
      const now = yield* nowMs;
      if (outcome._tag === "Failure") {
        const count = (failures.get(machineId) ?? 0) + 1;
        failures.set(machineId, count);
        nextPollAt.set(
          machineId,
          now + Math.min(BACKOFF_MAX_MS, Duration.toMillis(REACH_BRIDGE_INTERVAL) * 2 ** count),
        );
        // A machine gone a day: tell the Assistant once per ask, then stop waiting.
        const expired = records.filter(
          (record) =>
            now - DateTime.toEpochMillis(DateTime.makeUnsafe(record.askedAt)) >
            REACH_ASK_TIMEOUT_MS,
        );
        for (const record of expired) {
          yield* deliver(
            record,
            `${keyOf(record)}:timeout`,
            `Result from agent "${record.coordinatorTitle}" (threadId ${record.coordinatorThreadId}): no answer\n\n${record.machineLabel} has not answered for a day (${outcome.failure.detail}). Ask again when it is back.`,
            record.coordinatorTitle,
          );
        }
        if (expired.length > 0) yield* drop(new Set(expired.map(keyOf)));
        return;
      }
      failures.delete(machineId);
      nextPollAt.delete(machineId);
      const done = new Set<string>();
      for (const result of outcome.success.results) {
        const record = records.find(
          (entry) =>
            entry.coordinatorThreadId === result.threadId && entry.messageId === result.messageId,
        );
        if (record === undefined) continue;
        yield* deliver(record, keyOf(record), result.text, result.threadTitle);
        done.add(keyOf(record));
      }
      for (const lost of outcome.success.lost) {
        const record = records.find(
          (entry) =>
            entry.coordinatorThreadId === lost.threadId && entry.messageId === lost.messageId,
        );
        if (record === undefined) continue;
        yield* deliver(
          record,
          keyOf(record),
          `Result from agent "${record.coordinatorTitle}" (threadId ${record.coordinatorThreadId}): failed\n\nThat coordinator is gone on ${record.machineLabel}, so no answer will come.`,
          record.coordinatorTitle,
        );
        done.add(keyOf(record));
      }
      if (done.size > 0) yield* drop(done);
    });

  /**
   * Tells the sending thread what became of a message its tool call could not
   * confirm. The fixed id keeps a repeat after a restart from reporting twice.
   * Fails when the report could not be stored, so the message stays open.
   */
  const reportSend = (send: OpenSend, found: SendOutcome) =>
    Effect.gen(function* () {
      if (send.relay) return yield* reach.settleRelay?.(send, found) ?? Effect.void;
      const outcome: SendOutcome =
        found.kind === "delivered" && isUnconfirmedAnswer(found.result)
          ? { kind: "uncertain" }
          : found;
      const ask =
        send.op === "ask" && outcome.kind === "delivered"
          ? Option.getOrUndefined(decodeAsk(outcome.result))
          : undefined;
      if (ask !== undefined)
        yield* trackSaved(
          askRecord(
            { id: send.machineId, label: send.machineLabel },
            ask,
            send.threadId,
            send.sentAt,
          ),
        );
      const detail = "detail" in outcome && outcome.detail ? ` ${outcome.detail}` : "";
      const what = send.preview === "" ? "" : ` ("${send.preview}")`;
      const text = `Delivery report for your earlier ${send.ordered ? "message" : "request"} to ${send.machineLabel}${what}: ${
        outcome.kind === "delivered"
          ? ask !== undefined
            ? "it arrived, and the answer will come here. Do not ask again."
            : send.ordered
              ? "it arrived. Do not send it again."
              : `it was carried out. Do not repeat it.${answerText(outcome)}`
          : outcome.kind === "not-delivered"
            ? `it did not arrive and will not be delivered.${detail} Send it again if it is still needed.`
            : outcome.kind === "refused"
              ? `${send.machineLabel} answered with an error:${detail}`
              : `it is unknown whether it arrived.${detail || ` ${send.machineLabel} cannot confirm it.`} Check there before you send it again.`
      }`;
      const projectId = yield* writeDeliveryReport(engine, snapshots, {
        threadId: send.threadId,
        sendId: send.requestId,
        text,
      });
      if (projectId !== null) yield* reactor.enqueueProject(projectId);
    });

  // When to look again, by machine that gave no answer and by message without an outcome.
  // `outcome`: already known, but its report could not be stored yet.
  const sendChecks = new Map<string, { at: number; tries: number; outcome?: SendOutcome }>();
  const checkLater = (key: string, outcome?: SendOutcome) =>
    Effect.gen(function* () {
      const tries = (sendChecks.get(key)?.tries ?? 0) + 1;
      const delay = Duration.toMillis(REACH_BRIDGE_INTERVAL) * 2 ** tries;
      const at = (yield* nowMs) + Math.min(BACKOFF_MAX_MS, delay);
      sendChecks.set(key, { at, tries, ...(outcome ? { outcome } : {}) });
    });
  const isDue = (key: string, now: number) => (sendChecks.get(key)?.at ?? 0) <= now;
  /** Whether a machine gave no answer, so its other messages need not be looked up now. */
  const settleSend = (send: OpenSend, silent: boolean) =>
    Effect.gen(function* () {
      const { resolveSend, forgetSend } = reach;
      const known = sendChecks.get(send.requestId)?.outcome;
      // Its sender may still say it again after a restart, which settles it.
      if (sql && (yield* mayBeRepeated(sql, [reachSentId(send.requestId)]))) return silent;
      if (!resolveSend || !forgetSend || (silent && !known && !send.unsent)) return silent;
      const outcome = known ?? (yield* resolveSend(send));
      if (outcome === "silent") {
        yield* checkLater(send.machineId);
        return true;
      }
      if (!known && !send.unsent) sendChecks.delete(send.machineId);
      if (outcome === null) {
        yield* checkLater(send.requestId);
        return silent;
      }
      const report = reportSend(send, outcome);
      const reported = yield* (
        sql ? reportReachSend(sql, send.requestId, report) : report.pipe(Effect.as(true))
      ).pipe(
        // Such as a Project that is being moved: it delays only its own reports.
        Effect.catchCause((cause) =>
          (known
            ? Effect.void
            : Effect.logWarning("reach send not reported", {
                machineId: send.machineId,
                outcome: outcome.kind,
                cause: String(cause),
              })
          ).pipe(Effect.andThen(checkLater(send.requestId, outcome)), Effect.as(false)),
        ),
      );
      if (reported) {
        yield* forgetSend(send.requestId);
        sendChecks.delete(send.requestId);
      }
      return silent;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("reach send not settled", {
          machineId: send.machineId,
          cause: String(cause),
        }).pipe(Effect.andThen(checkLater(send.requestId)), Effect.as(silent)),
      ),
    );
  /** Messages whose tool call ended before their outcome was known. Never sends anything. */
  const settleSends = Effect.gen(function* () {
    if (!reach.unsettledSends) return;
    const now = yield* nowMs;
    const due = (yield* reach.unsettledSends).filter((send) => isDue(send.requestId, now));
    yield* Effect.forEach(
      Map.groupBy(due, (send) => send.machineId),
      ([machineId, sends]) =>
        Effect.gen(function* () {
          let silent = !isDue(machineId, now);
          for (const send of sends) silent = yield* settleSend(send, silent);
        }),
      { concurrency: 4, discard: true },
    );
  });

  const pollOnce = Effect.gen(function* () {
    yield* settleSends;
    const records = yield* open;
    const byMachine = new Map<string, Array<ReachAskRecord>>();
    for (const record of records) {
      byMachine.set(record.machineId, [...(byMachine.get(record.machineId) ?? []), record]);
    }
    const now = yield* nowMs;
    yield* Effect.forEach(
      [...byMachine].filter(([machineId]) => (nextPollAt.get(machineId) ?? 0) <= now),
      ([machineId, machineRecords]) =>
        pollMachine(machineId, machineRecords).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reach answer poll failed", { machineId, cause: String(cause) }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  const loop = Effect.gen(function* () {
    while (true) {
      yield* pollOnce;
      yield* Effect.sleep(REACH_BRIDGE_INTERVAL);
    }
  });

  const dropFor = (replyTo: string) =>
    open.pipe(
      Effect.flatMap((records) =>
        drop(new Set(records.filter((entry) => entry.replyTo === replyTo).map(keyOf))),
      ),
    );

  return {
    track,
    open,
    dropFor,
    start: () => forkParked(loop),
    pollOnce,
  } satisfies ReachBridgeShape;
});

/** Starts polling when built, parked behind server activation like the reactors. */
export const ReachBridgeLive = Layer.effect(
  ReachBridge,
  Effect.gen(function* () {
    const bridge = yield* makeReachBridge;
    yield* bridge.start();
    return bridge;
  }),
);
