/**
 * The calling side of cross-server reach: one op on a linked machine over the
 * linked-machine link (its token, identity pinning and URL rules). Tools on
 * this server use it to reach Projects or the Assistant on another server.
 * Fork-owned; see docs/internals/assistant-cross-server-reach.md.
 *
 * @module Reach
 */
import type { OrchestrationShellSnapshot } from "@cp/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  NOT_SENT,
  REACH_REFUSED,
  REACH_REQUEST_TIMEOUT,
} from "../agentMachines/AgentMachineClient.ts";
import {
  epochMs,
  sendDeadline,
  STALL_BUDGET_MS,
  stallDelayMs,
  TOOL_SEND_BUDGET_MS,
  withSendDeadline,
} from "../agentMachines/patientShell.ts";
import { AgentMachines, type MachineHealth } from "../agentMachines/AgentMachines.ts";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { isSameSender, readSenderTurn } from "../orchestration/senderTurn.ts";
import { makeReachOutbox, type OpenSend } from "./reachOutbox.ts";
import { settleOpenReceipt } from "./reachReceipts.ts";
import { forgetSent, noteSent, reachInputHash } from "./reachSent.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  DescribeResult,
  type OverviewProject,
  OverviewResult,
  OutcomeResult,
  ReachResponse,
  reachRepeat,
  type ReachCaller,
  type ReachOp,
} from "./reachProtocol.ts";

export class ReachError extends Schema.TaggedError<ReachError>()("ReachError", {
  /**
   * `offline`: not reachable now. `timeout`: sent, no answer in time, it may
   * still finish. `relink`: token refused. `refused`: it answered with an error.
   */
  kind: Schema.Literals(["offline", "timeout", "relink", "refused"]),
  machineId: Schema.String,
  machineLabel: Schema.String,
  detail: Schema.String,
  /** The machine proved that nothing was delivered. */
  unsent: Schema.optionalKey(Schema.Literal(true)),
  /** It may have been delivered. */
  uncertain: Schema.optionalKey(Schema.Literal(true)),
  /** The bridge still finds out what became of it, for the machine that asked. */
  open: Schema.optionalKey(Schema.Literal(true)),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ReachMachine {
  readonly id: string;
  readonly label: string;
}

export interface RemoteAssistant {
  readonly machineId: string;
  readonly machineLabel: string;
  readonly threadId: string;
  readonly projectId: string;
}

export interface ReachShape {
  /** Every linked machine. */
  readonly machines: Effect.Effect<ReadonlyArray<ReachMachine>>;
  readonly cachedShell?: (machineId: string) => OrchestrationShellSnapshot | undefined;
  readonly statusCardFor?: (id: string) => boolean | undefined;
  readonly statusActionsFor?: (id: string) => boolean | undefined;
  readonly statusQuestionsFor?: (id: string) => boolean | undefined;
  readonly managerInstructionsFor?: (id: string) => boolean | undefined;
  readonly healthOf: (machineId: string) => Effect.Effect<MachineHealth>;
  /** This server, as a caller: its environment id and label. */
  readonly self: Effect.Effect<{ readonly environmentId: string; readonly label: string }>;
  /** Runs one op on a linked machine and decodes its result. */
  readonly call: <A, I>(
    machine: ReachMachine,
    op: ReachOp,
    input: unknown,
    caller: { readonly threadId: string; readonly threadTitle: string },
    result: Schema.Codec<A, I>,
    options?: CallOptions<A>,
  ) => Effect.Effect<A, ReachError>;
  /** Messages whose call ended without an outcome. The bridge resolves and reports them. */
  readonly unsettledSends?: Effect.Effect<ReadonlyArray<OpenSend>>;
  /**
   * Finds out what became of one, and withdraws it if it never arrived. It never
   * sends. Null while that is still unknown, "silent" when the machine gave no
   * answer at all.
   */
  readonly resolveSend?: (send: OpenSend) => Effect.Effect<SendOutcome | "silent" | null>;
  /** Gives the outcome of a relayed message to the machine that asked for it. */
  readonly settleRelay?: (send: OpenSend, outcome: SendOutcome) => Effect.Effect<void, Error>;
  /** Its outcome was reported. */
  readonly forgetSend?: (requestId: string) => Effect.Effect<void>;
  /** The user's Assistant on a linked machine, cached for a minute. None when no machine has one. */
  readonly findAssistant: Effect.Effect<Option.Option<RemoteAssistant>>;
  /**
   * A machine's overview. On failure, the last one it gave (if any) comes
   * back with the error, so a sleeping machine still lists its Projects.
   */
  readonly overview: (
    machine: ReachMachine,
    caller: { readonly threadId: string; readonly threadTitle: string },
  ) => Effect.Effect<
    { readonly result: OverviewResult; readonly at: string },
    { readonly error: ReachError; readonly lastKnown: OverviewResult | null }
  >;
  /**
   * The linked machine that runs a Project, from the last overviews; asks
   * every machine again when it is not known. None when no machine has it.
   */
  readonly locateProject: (
    projectId: string,
    caller: { readonly threadId: string; readonly threadTitle: string },
  ) => Effect.Effect<
    Option.Option<{ readonly machine: ReachMachine; readonly project: OverviewProject }>
  >;
  /** The linked machine that has a thread, from the last overviews' coordinators and workspaces. */
  readonly locateThread: (threadId: string) => Effect.Effect<Option.Option<ReachMachine>>;
}

/** No linked machines: what tests and builds without the live layer see. */
export const unlinkedReach: ReachShape = {
  machines: Effect.succeed([]),
  healthOf: () => Effect.succeed({ status: "unknown", detail: null, lastSeenAt: null }),
  self: Effect.succeed({ environmentId: "", label: "" }),
  call: (machine) =>
    Effect.fail(
      new ReachError({
        kind: "offline",
        machineId: machine.id,
        machineLabel: machine.label,
        detail: `${machine.label} is not linked.`,
      }),
    ),
  findAssistant: Effect.succeedNone,
  overview: (machine) =>
    Effect.fail({
      error: new ReachError({
        kind: "offline",
        machineId: machine.id,
        machineLabel: machine.label,
        detail: `${machine.label} is not linked.`,
      }),
      lastKnown: null,
    }),
  locateProject: () => Effect.succeedNone,
  locateThread: () => Effect.succeedNone,
};

/** A reference, so code and tests that never link a machine need not provide it. */
export const Reach = Context.Reference<ReachShape>("cp/reach/Reach", {
  defaultValue: () => unlinkedReach,
});

const ASSISTANT_CACHE_MS = 60_000;

/** How a failure reads to an agent: names the machine and what to do. */
export function reachFailureDetail(
  machineLabel: string,
  kind: "offline" | "relink",
  lastSeenAt: string | null,
): string {
  if (kind === "relink") {
    return `${machineLabel} refused this machine's token. Link it again in Settings > Connections > Agent machines.`;
  }
  const seen = lastSeenAt === null ? "" : `, last seen ${lastSeenAt}`;
  return `${machineLabel} is offline${seen}. Nothing was sent; try again when it is awake.`;
}

/** How long a tool call keeps trying before the bridge takes the message over. */
const REACH_SEND_BUDGET_MS = TOOL_SEND_BUDGET_MS;
const EARLIER_CHECK_MS = 1000;
const LOOKUP_TIMEOUT = Duration.seconds(5);
/** After this a message without a proven outcome is reported as uncertain. */
export const REACH_SEND_GIVE_UP_MS = 24 * 60 * 60 * 1000;

const MAYBE_ARRIVED =
  "It is unknown whether the message arrived. Check the agent with cp_agent_read before you send it again.";
const MAY_FINISH = "It may still finish what was asked.";

interface AttemptOptions {
  readonly timeout?: Duration.Duration;
  /** Call even if the machine failed a moment ago (a confirmation must not reuse that). */
  readonly fresh?: boolean;
}

interface CallOptions<A = unknown> extends AttemptOptions {
  /** The request of another machine that this one passes on. */
  readonly relay?: { readonly callerId: string; readonly requestId: string };
  /**
   * Runs once a message is known to be delivered, before it is forgotten, so a
   * cancelled call cannot lose it. The bridge does the same for a late outcome.
   */
  readonly onDelivered?: (result: A) => Effect.Effect<void>;
  /**
   * Runs before a message is recorded and so before it can leave. Its caller keeps the id,
   * and finds the message by it after a restart. If it fails, nothing is sent.
   */
  readonly onRecording?: (requestId: string) => Effect.Effect<void, SqlError>;
}

type Attempt =
  | { readonly proof: "answered"; readonly answer: ReachResponse }
  /**
   * `not-sent`: it did not run, and may be tried again. `none`: it may have
   * arrived. `final`: trying again changes nothing.
   */
  | { readonly proof: "not-sent" | "none" | "final"; readonly error: ReachError };

/** What finally became of a message whose call ended without an answer. */
export type SendOutcome =
  | { readonly kind: "delivered"; readonly result: unknown }
  | { readonly kind: "not-delivered" | "uncertain"; readonly detail?: string }
  /** It answered with an error, without proof that nothing was delivered. */
  | { readonly kind: "refused"; readonly detail: string };

function responseOf(send: OpenSend, outcome: SendOutcome): ReachResponse {
  switch (outcome.kind) {
    case "delivered":
      return { ok: true, result: outcome.result };
    case "refused":
      return { ok: false, error: outcome.detail };
    case "not-delivered":
      return {
        ok: false,
        error: outcome.detail ?? `It never reached ${send.machineLabel}. Nothing was sent.`,
        unsent: true,
      };
    case "uncertain":
      return {
        ok: false,
        error: outcome.detail ?? `${send.machineLabel} cannot confirm it. ${MAYBE_ARRIVED}`,
        uncertain: true,
      };
  }
}

const decodeOutcome = Schema.decodeUnknownOption(OutcomeResult);

const recordOf = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Readonly<Record<string, unknown>>;

const isManagedSend = (op: ReachOp, input: unknown) => {
  const inner = op === "agent.peerRelay" ? recordOf(recordOf(input).original).input : input;
  return recordOf(inner).action === "manage" && recordOf(recordOf(inner).operation).op === "send";
};

/** A message to an agent, whose order counts, and not a create, stop or settle. */
const isMessage = (op: ReachOp, input: unknown) =>
  reachRepeat(op, input) === "message" || isManagedSend(op, input);

const PREVIEW_CHARS = 120;
/** The start of the text a message carries, wherever its op keeps it. */
function previewOf(input: unknown): string {
  const body = recordOf(input);
  const managed = recordOf(recordOf(body.operation).input);
  const text = [body.message, body.question, body.text, managed.message, managed.title].find(
    (value) => typeof value === "string",
  ) as string | undefined;
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS)}...` : line;
}

const decodeResponse = Schema.decodeUnknownOption(ReachResponse);

const LastOverviewsJson = Schema.fromJsonString(Schema.Record(Schema.String, OverviewResult));
const encodeLastOverviews = Schema.encodeEffect(LastOverviewsJson);
const decodeLastOverviews = Schema.decodeUnknownEffect(LastOverviewsJson);

export const make = Effect.gen(function* () {
  const agentMachines = yield* AgentMachines;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const outbox = makeReachOutbox(sql);
  let assistantCache: { atMs: number; value: Option.Option<RemoteAssistant> } | null = null;
  // Each machine's last overview, kept across restarts so a sleeping machine's
  // Projects still show (as stale) after this server restarts.
  const overviewsPath = `${config.stateDir}/reach-overviews.json`;
  const lastOverview = new Map<string, OverviewResult>(
    Object.entries(
      yield* fileSystem.readFileString(overviewsPath).pipe(
        Effect.flatMap(decodeLastOverviews),
        Effect.orElseSucceed((): Record<string, OverviewResult> => ({})),
      ),
    ),
  );
  const saveOverviews = Effect.suspend(() =>
    encodeLastOverviews(Object.fromEntries(lastOverview)),
  ).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: overviewsPath, contents })),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.ignore,
  );

  // The id and label never change while the server runs. The full descriptor also
  // reads secrets and settings from disk, so calls must not rebuild it.
  const descriptor = yield* environment.getDescriptor;
  const me = { environmentId: descriptor.environmentId as string, label: descriptor.label };
  const self = Effect.succeed(me);

  /** One request over the wire, and what a failure proves about it. */
  const attempt = (
    machine: ReachMachine,
    request: { readonly requestId: string; readonly op: ReachOp; readonly input: unknown },
    caller: { readonly threadId: string; readonly threadTitle: string },
    options: AttemptOptions | undefined,
    uncertain: string,
  ): Effect.Effect<Attempt> =>
    Effect.gen(function* () {
      const { requestId, op, input } = request;
      const now = yield* epochMs;
      const left = (yield* sendDeadline(Number.POSITIVE_INFINITY)) - now;
      const body = {
        op,
        requestId,
        caller: {
          environmentId: me.environmentId,
          label: me.label,
          threadId: caller.threadId,
          threadTitle: caller.threadTitle,
        } satisfies ReachCaller,
        input,
      };
      const failed = (
        proof: Exclude<Attempt["proof"], "answered">,
        kind: ReachError["kind"],
        detail: string,
        unsent = false,
      ): Attempt => ({
        proof,
        error: new ReachError({
          kind,
          machineId: machine.id,
          machineLabel: machine.label,
          detail,
          ...(unsent ? { unsent: true } : {}),
          ...(proof === "none" ? { uncertain: true } : {}),
        }),
      });
      if (left <= 0)
        return failed(
          "not-sent",
          "timeout",
          `There was no time left to reach ${machine.label}. Nothing was sent; try again.`,
          true,
        );
      noteSent({ requestId, op, inputHash: reachInputHash(input), receiver: machine.id }, now);
      const bound =
        left < Duration.toMillis(options?.timeout ?? REACH_REQUEST_TIMEOUT)
          ? { ...options, timeout: Duration.millis(left) }
          : options;
      const outcome = yield* agentMachines.reach(machine.id, body, bound).pipe(Effect.result);
      if (Result.isFailure(outcome)) {
        const error = outcome.failure;
        const unsent = error.code === NOT_SENT;
        // Only a request that never left, or a refused token, proves nothing was sent.
        // A connection that dropped later may have delivered it.
        switch (error.kind) {
          case "unauthorized":
          case "unreachable": {
            const health = yield* agentMachines.healthOf(machine.id);
            if (error.kind === "unauthorized")
              return failed(
                "final",
                "relink",
                reachFailureDetail(machine.label, "relink", health.lastSeenAt),
                true,
              );
            return unsent
              ? failed(
                  "not-sent",
                  "offline",
                  reachFailureDetail(machine.label, "offline", health.lastSeenAt),
                  true,
                )
              : failed(
                  "none",
                  "offline",
                  `The connection to ${machine.label} dropped before it answered. ${uncertain}`,
                );
          }
          case "timeout":
            return unsent
              ? failed(
                  "not-sent",
                  "timeout",
                  `${machine.label} did not answer in time. Nothing was sent; try again.`,
                  true,
                )
              : failed("none", "timeout", `${machine.label} did not answer in time. ${uncertain}`);
          default:
            // It answered: say what it said, never that it is offline. An error from
            // something in between, such as a tunnel, says nothing about the message.
            return error.kind === "rejected" && error.code !== REACH_REFUSED
              ? failed("none", "refused", `${machine.label}: ${error.detail} ${uncertain}`.trim())
              : failed("final", "refused", `${machine.label}: ${error.detail}`);
        }
      }
      const response = decodeResponse(outcome.success);
      if (Option.isNone(response))
        return failed(
          "none",
          "refused",
          `${machine.label} sent an answer this machine cannot read. ${uncertain}`.trim(),
        );
      const answer = response.value;
      if (!answer.ok && answer.retry === true)
        return failed("not-sent", "refused", answer.error, answer.unsent);
      if (!answer.ok && answer.open === true) return failed("none", "timeout", answer.error);
      return { proof: "answered", answer };
    });

  const newRequestId = crypto.randomUUIDv4.pipe(
    Effect.orDie,
    Effect.map((id) => id.replaceAll("-", "")),
  );

  /** Whether the machine was up when last asked. One known to be asleep is not waited for. */
  const maybeUp = (machineId: string) =>
    agentMachines
      .healthOf(machineId)
      .pipe(Effect.map(({ status }) => status === "connected" || status === "unknown"));

  /** Asks the machine what became of a request. Null when its answer does not say. */
  const lookUp = (
    machine: ReachMachine,
    send: { readonly requestId: string; readonly op: string; readonly inputHash: string },
    caller: { readonly threadId: string; readonly threadTitle: string },
    close: boolean,
  ) =>
    Effect.gen(function* () {
      const { requestId, op, inputHash } = send;
      const input = { requestId, op, inputHash, ...(close ? { close } : {}) };
      const asked = yield* attempt(
        machine,
        { requestId: yield* newRequestId, op: "outcome", input },
        caller,
        { fresh: true, timeout: LOOKUP_TIMEOUT },
        "",
      );
      if (asked.proof === "answered")
        return asked.answer.ok ? Option.getOrNull(decodeOutcome(asked.answer.result)) : null;
      // A server without this op turns the request away before reading it.
      return asked.proof === "final" && asked.error.kind === "refused"
        ? ("unsupported" as const)
        : ("silent" as const);
    });

  /**
   * One message under one id. It is repeated only when it is proven that it did
   * not arrive; anything uncertain is looked up on the machine instead. Whatever
   * is still open when the time is up is left to the bridge.
   */
  const deliver = (
    machine: ReachMachine,
    op: ReachOp,
    input: unknown,
    caller: { readonly threadId: string; readonly threadTitle: string },
    options: AttemptOptions & Pick<CallOptions, "relay" | "onRecording">,
    accept: (response: ReachResponse) => Effect.Effect<void>,
  ): Effect.Effect<ReachResponse, ReachError> =>
    Effect.gen(function* () {
      const requestId = yield* newRequestId;
      const { relay, onRecording, ...attemptOptions } = options;
      const send = { requestId, op, inputHash: reachInputHash(input) };
      const deadline = yield* sendDeadline(REACH_SEND_BUDGET_MS);
      const wait = yield* maybeUp(machine.id);
      const refused = (detail: string, unsent = false) =>
        new ReachError({
          kind: "refused",
          machineId: machine.id,
          machineLabel: machine.label,
          detail,
          ...(unsent ? { unsent: true } : {}),
        });
      const notRecorded = () =>
        refused(
          "Control Plane could not record this message, so nothing was sent. Try again.",
          true,
        );
      const turn = yield* readSenderTurn(sql, caller.threadId).pipe(Effect.mapError(notRecorded));
      // Whether an attempt may have arrived, and whether one is out right now.
      let doubt = false;
      let out = false;
      const settle = Effect.suspend(() => {
        forgetSent(requestId);
        return outbox.remove(requestId);
      });
      /** From here on only the bridge acts on it. A copy still on its way is refused. */
      const release = (unsent: boolean) =>
        Effect.suspend(() => {
          forgetSent(requestId);
          return outbox.release(requestId, unsent);
        });
      const finish = (response: ReachResponse) =>
        accept(response).pipe(Effect.andThen(settle), Effect.as(response), Effect.uninterruptible);
      const work = Effect.gen(function* () {
        if (!(yield* earlierSettled(machine, requestId, caller, wait, deadline))) {
          yield* settle;
          return yield* refused(
            `An earlier message to ${machine.label} is still being delivered, so this one was not sent, to keep their order. Send it again in a moment.`,
            true,
          );
        }
        let last: ReachError | undefined;
        for (let tries = 0; ; tries++) {
          if (tries > 0) {
            const delay = stallDelayMs(tries - 1);
            if ((!wait && !doubt) || (yield* epochMs) + delay >= deadline) break;
            yield* Effect.sleep(delay);
            if (doubt) {
              const found = yield* lookUp(machine, send, caller, false);
              if (found === "unsupported") {
                yield* settle;
                return yield* last!;
              }
              if (found === "silent" || found === null) continue;
              if (found.state === "running" || found.state === "open") continue;
              if (found.state === "done") return yield* finish(found.response);
              if (found.state === "mismatch") {
                yield* settle;
                return yield* refused(`${machine.label} used this request for something else.`);
              }
            }
            // A retry carries no more authority than the turn that asked for it.
            const latest = yield* readSenderTurn(sql, caller.threadId).pipe(Effect.option);
            if (Option.isNone(latest)) continue;
            if (!isSameSender(turn, latest.value)) {
              yield* release(!doubt);
              return yield* refused(
                `The turn that sent this ended before ${machine.label} answered, so it was not sent again.`,
                !doubt,
              );
            }
          }
          out = true;
          const tried = yield* attempt(
            machine,
            { requestId, op, input },
            caller,
            tries > 0 ? { ...attemptOptions, fresh: true } : attemptOptions,
            MAYBE_ARRIVED,
          );
          out = false;
          if (tried.proof === "answered") return yield* finish(tried.answer);
          last = tried.error;
          if (tried.proof === "none") doubt = true;
          else if (tried.proof === "final") break;
        }
        if (!doubt) {
          yield* settle;
          return yield* last!;
        }
        yield* release(false);
        return yield* new ReachError({
          kind: last!.kind,
          machineId: machine.id,
          machineLabel: machine.label,
          // Whoever asked for a relay may be too old to ask for its outcome later.
          detail: relay
            ? `${machine.label} has not confirmed this yet. ${MAYBE_ARRIVED}`
            : `${machine.label} has not confirmed this yet, so it is unknown whether it arrived. Do not send it again: Control Plane keeps checking, and the outcome follows in this thread.`,
          uncertain: true,
          ...(relay ? { open: true } : {}),
        });
      });
      if (onRecording) yield* onRecording(requestId).pipe(Effect.mapError(notRecorded));
      return yield* outbox
        .add(
          requestId,
          {
            op,
            inputHash: send.inputHash,
            machineId: machine.id,
            machineLabel: machine.label,
            threadId: caller.threadId,
            preview: previewOf(input),
            ...(isMessage(op, input) ? { ordered: true } : {}),
            ...(relay ? { relay } : {}),
          },
          turn?.turn ?? null,
        )
        .pipe(
          Effect.mapError(notRecorded),
          Effect.andThen(withSendDeadline(work, REACH_SEND_BUDGET_MS)),
          Effect.onInterrupt(() => release(!doubt && !out)),
        );
    });

  /**
   * Whether every message an earlier turn of this thread sent there has come to
   * rest, so a later one cannot overtake it. One that never arrived is withdrawn.
   */
  const earlierSettled = (
    machine: ReachMachine,
    requestId: string,
    caller: { readonly threadId: string; readonly threadTitle: string },
    wait: boolean,
    deadline: number,
  ) =>
    Effect.gen(function* () {
      const rested = new Set<string>();
      while (true) {
        let busy = false;
        for (const { send, active } of outbox.earlier(requestId)) {
          if (rested.has(send.requestId)) continue;
          const found = active ? null : yield* lookUp(machine, send, caller, true);
          if (
            found === "unsupported" ||
            (found !== "silent" && found !== null && found.state !== "running")
          ) {
            rested.add(send.requestId);
            continue;
          }
          busy = true;
          break;
        }
        // A machine that is away takes neither message.
        if (!busy || !wait) return true;
        if ((yield* epochMs) + EARLIER_CHECK_MS >= deadline) return false;
        yield* Effect.sleep(EARLIER_CHECK_MS);
      }
    });

  /** Something safe to ask twice: again under a new id until the machine answers. */
  const askAgain = (
    machine: ReachMachine,
    op: ReachOp,
    input: unknown,
    caller: { readonly threadId: string; readonly threadTitle: string },
    options: AttemptOptions | undefined,
  ): Effect.Effect<ReachResponse, ReachError> =>
    Effect.gen(function* () {
      const wait = yield* maybeUp(machine.id);
      const deadline = yield* sendDeadline(STALL_BUDGET_MS);
      for (let tries = 0; ; tries++) {
        const tried = yield* attempt(
          machine,
          { requestId: yield* newRequestId, op, input },
          caller,
          tries > 0 ? { ...options, fresh: true } : options,
          MAY_FINISH,
        );
        if (tried.proof === "answered") return tried.answer;
        const delay = stallDelayMs(tries);
        if (tried.proof === "final" || !wait || (yield* epochMs) + delay >= deadline)
          return yield* tried.error;
        yield* Effect.sleep(delay);
      }
    });

  const call: ReachShape["call"] = (machine, op, input, caller, result, options) =>
    Effect.gen(function* () {
      const repeat = reachRepeat(op, input);
      // A managed message may traverse a former home, then dispatch to
      // the worker. Bound each outer hop beyond the inner admission checks.
      const seconds =
        op === "thread.send"
          ? 16
          : repeat === "message" || isManagedSend(op, input)
            ? op === "agent.peerRelay"
              ? 20
              : op === "agent.peers" || op === "agent.movedPeers"
                ? 25
                : undefined
            : undefined;
      const { onDelivered, ...given } = options ?? {};
      const budget =
        seconds && !given.timeout ? { ...given, timeout: Duration.seconds(seconds) } : given;
      const decodeResult = Schema.decodeUnknownEffect(result);
      const accept = (response: ReachResponse) =>
        response.ok && onDelivered
          ? decodeResult(response.result).pipe(Effect.flatMap(onDelivered), Effect.ignore)
          : Effect.void;
      const refused = (detail: string, flags: Pick<ReachError, "unsent" | "uncertain"> = {}) =>
        new ReachError({
          kind: "refused",
          machineId: machine.id,
          machineLabel: machine.label,
          detail,
          ...(flags.unsent ? { unsent: true } : {}),
          ...(flags.uncertain ? { uncertain: true } : {}),
        });
      const response =
        repeat === "message" || repeat === "once"
          ? yield* deliver(machine, op, input, caller, budget, accept)
          : repeat === "read"
            ? yield* askAgain(machine, op, input, caller, budget)
            : yield* attempt(
                machine,
                { requestId: yield* newRequestId, op, input },
                caller,
                budget,
                MAY_FINISH,
              ).pipe(
                Effect.flatMap((tried) =>
                  tried.proof === "answered"
                    ? Effect.succeed(tried.answer)
                    : Effect.fail(tried.error),
                ),
              );
      if (!response.ok) return yield* refused(response.error, response);
      return yield* decodeResult(response.result).pipe(
        Effect.mapError(() => refused(`${machine.label} sent an answer this machine cannot read.`)),
      );
    });

  const resolveSend = (send: OpenSend): Effect.Effect<SendOutcome | "silent" | null> =>
    Effect.gen(function* () {
      if (send.unsent) return { kind: "not-delivered" };
      const machine = { id: send.machineId, label: send.machineLabel };
      // Refused from here on, by this side and then by the other: "not delivered" stays true.
      forgetSent(send.requestId);
      const found = yield* lookUp(machine, send, { threadId: "", threadTitle: "" }, true);
      if (found === "unsupported") return { kind: "uncertain" };
      // Far in the future means this machine's clock was set back, so the real age is unknown.
      const old = Math.abs((yield* epochMs) - Date.parse(send.sentAt)) >= REACH_SEND_GIVE_UP_MS;
      if (found === "silent" || found === null) return old ? { kind: "uncertain" } : found;
      if (found.state === "running" || found.state === "open")
        return old ? { kind: "uncertain" } : null;
      // The other side forgets what it received after a few days, so then no trace proves nothing.
      if (found.state === "unknown") return { kind: old ? "uncertain" : "not-delivered" };
      if (found.state !== "done") return { kind: "uncertain" };
      const { response } = found;
      if (response.ok) return { kind: "delivered", result: response.result };
      const kind = response.uncertain ? "uncertain" : response.unsent ? "not-delivered" : "refused";
      return { kind, detail: response.error };
    });

  const settleRelay = (send: OpenSend, outcome: SendOutcome) =>
    send.relay ? settleOpenReceipt(sql, send.relay, responseOf(send, outcome)) : Effect.void;

  const findAssistant = Effect.gen(function* () {
    const nowMs = yield* epochMs;
    if (assistantCache !== null && nowMs - assistantCache.atMs < ASSISTANT_CACHE_MS) {
      return assistantCache.value;
    }
    const machines = yield* agentMachines.linked;
    let found: Option.Option<RemoteAssistant> = Option.none();
    let unanswered = 0;
    const answers = yield* Effect.forEach(
      machines,
      (machine) =>
        call(machine, "describe", {}, { threadId: "", threadTitle: "" }, DescribeResult).pipe(
          Effect.option,
          Effect.map((described) => ({ machine, described })),
        ),
      { concurrency: 4 },
    );
    for (const { machine, described } of answers) {
      if (Option.isNone(described)) {
        unanswered += 1;
        continue;
      }
      const assistant = described.value.assistant;
      if (assistant !== null) {
        found = Option.some({
          machineId: machine.id,
          machineLabel: machine.label,
          threadId: assistant.threadId,
          projectId: assistant.projectId,
        });
        break;
      }
    }
    // Only a definite answer is cached: an offline machine is asked again next time.
    if (Option.isSome(found) || unanswered === 0) {
      assistantCache = { atMs: nowMs, value: found };
    }
    return found;
  });

  const overview: ReachShape["overview"] = (machine, caller) =>
    call(machine, "overview", {}, caller, OverviewResult).pipe(
      Effect.tap((result) =>
        Effect.suspend(() => {
          lastOverview.set(machine.id, result);
          return saveOverviews;
        }),
      ),
      Effect.flatMap((result) =>
        DateTime.now.pipe(Effect.map((now) => ({ result, at: DateTime.formatIso(now) }))),
      ),
      Effect.mapError((error) => ({ error, lastKnown: lastOverview.get(machine.id) ?? null })),
    );

  const knownMachineOf = (
    machines: ReadonlyArray<ReachMachine>,
    has: (result: OverviewResult) => boolean,
  ): Option.Option<ReachMachine> => {
    for (const machine of machines) {
      const known = lastOverview.get(machine.id);
      if (known !== undefined && has(known)) return Option.some(machine);
    }
    return Option.none();
  };

  const locateProject: ReachShape["locateProject"] = (projectId, caller) =>
    Effect.gen(function* () {
      const machines = yield* agentMachines.linked;
      const has = (result: OverviewResult) =>
        result.projects.some((project) => project.projectId === projectId);
      const withProject = (machine: Option.Option<ReachMachine>) =>
        Option.flatMap(machine, (found) =>
          Option.fromNullishOr(
            lastOverview.get(found.id)?.projects.find((project) => project.projectId === projectId),
          ).pipe(Option.map((project) => ({ machine: found, project }))),
        );
      const known = knownMachineOf(machines, has);
      if (Option.isSome(known)) return withProject(known);
      yield* Effect.forEach(machines, (machine) => Effect.ignore(overview(machine, caller)), {
        concurrency: 4,
        discard: true,
      });
      return withProject(knownMachineOf(machines, has));
    });

  const locateThread: ReachShape["locateThread"] = (threadId) =>
    agentMachines.linked.pipe(
      Effect.map((machines) =>
        knownMachineOf(
          machines,
          (result) =>
            result.projects.some((project) => project.coordinatorThreadId === threadId) ||
            result.workspaces.some((thread) => thread.threadId === threadId),
        ),
      ),
    );

  return {
    overview,
    locateProject,
    locateThread,
    machines: agentMachines.linked,
    cachedShell: (id) => agentMachines.cachedShell?.(id),
    statusCardFor: (id) => agentMachines.statusCardFor?.(id),
    statusActionsFor: (id) => agentMachines.statusActionsFor?.(id),
    statusQuestionsFor: (id) => agentMachines.statusQuestionsFor?.(id),
    managerInstructionsFor: (id) => agentMachines.managerInstructionsFor?.(id),
    healthOf: agentMachines.healthOf,
    self,
    call,
    unsettledSends: outbox.unsettled,
    resolveSend,
    settleRelay,
    forgetSend: outbox.remove,
    findAssistant,
  } satisfies ReachShape;
});

export const ReachLive = Layer.effect(Reach, make);
