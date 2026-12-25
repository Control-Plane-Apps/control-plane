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

import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { NOT_SENT, REACH_REFUSED } from "../agentMachines/AgentMachineClient.ts";
import { STALL_BUDGET_MS, stallDelayMs } from "../agentMachines/patientShell.ts";
import { AgentMachines, type MachineHealth } from "../agentMachines/AgentMachines.ts";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { isSameSender, readSenderTurn } from "../orchestration/senderTurn.ts";
import { makeReachOutbox, type OpenSend } from "./reachOutbox.ts";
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
    options?: CallOptions,
  ) => Effect.Effect<A, ReachError>;
  /** Messages whose call ended without an outcome. The bridge resolves and reports them. */
  readonly unsettledSends?: Effect.Effect<ReadonlyArray<OpenSend>>;
  /**
   * Finds out what became of one, and withdraws it if it never arrived. It never
   * sends. Null while that is still unknown.
   */
  readonly resolveSend?: (send: OpenSend) => Effect.Effect<SendOutcome | null>;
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
export const REACH_SEND_BUDGET_MS = 45_000;
const LOOKUP_TIMEOUT = Duration.seconds(5);
/** After this an unreachable machine's message is reported as uncertain. */
export const REACH_SEND_GIVE_UP_MS = 24 * 60 * 60 * 1000;

const MAYBE_ARRIVED =
  "It is unknown whether the message arrived. Check the agent with cp_agent_read before sending it again.";
const MAY_FINISH = "It may still finish what was asked.";

interface CallOptions {
  readonly timeout?: Duration.Duration;
  /** Call even if the machine failed a moment ago (a confirmation must not reuse that). */
  readonly fresh?: boolean;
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
  | { readonly kind: "delivered" | "not-delivered" | "uncertain" }
  | { readonly kind: "refused"; readonly detail: string };

const decodeOutcome = Schema.decodeUnknownOption(OutcomeResult);

const recordOf = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Readonly<Record<string, unknown>>;

const isManagedSend = (op: ReachOp, input: unknown) => {
  const inner = op === "agent.peerRelay" ? recordOf(recordOf(input).original).input : input;
  return recordOf(inner).action === "manage" && recordOf(recordOf(inner).operation).op === "send";
};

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
    options: CallOptions | undefined,
    uncertain: string,
  ): Effect.Effect<Attempt> =>
    Effect.gen(function* () {
      const { requestId, op, input } = request;
      noteSent(
        { requestId, op, inputHash: reachInputHash(input), receiver: machine.id },
        DateTime.toEpochMillis(yield* DateTime.now),
      );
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
        }),
      });
      const outcome = yield* agentMachines.reach(machine.id, body, options).pipe(Effect.result);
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
            return failed(
              error.kind === "rejected" && error.code !== REACH_REFUSED ? "none" : "final",
              "refused",
              `${machine.label}: ${error.detail}`,
            );
        }
      }
      const response = decodeResponse(outcome.success);
      if (Option.isNone(response))
        return failed(
          "none",
          "refused",
          `${machine.label} sent an answer this machine cannot read.`,
        );
      const answer = response.value;
      if (!answer.ok && answer.retry === true)
        return failed("not-sent", "refused", answer.error, answer.unsent);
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

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  /** Asks the machine what became of a request. Null when it did not say. */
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
        : null;
    });

  /**
   * One message under one id. It is repeated only when it is proven that it did
   * not arrive; anything uncertain is looked up on the machine instead.
   */
  const deliver = (
    machine: ReachMachine,
    op: ReachOp,
    input: unknown,
    caller: { readonly threadId: string; readonly threadTitle: string },
    options: CallOptions | undefined,
  ): Effect.Effect<ReachResponse, ReachError> =>
    Effect.gen(function* () {
      const requestId = yield* newRequestId;
      const send = { requestId, op, inputHash: reachInputHash(input) };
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
      yield* outbox
        .add(requestId, {
          op,
          inputHash: send.inputHash,
          machineId: machine.id,
          machineLabel: machine.label,
          threadId: caller.threadId,
          preview: previewOf(input),
        })
        .pipe(Effect.mapError(notRecorded));
      const settle = Effect.suspend(() => {
        forgetSent(requestId);
        return outbox.remove(requestId);
      });
      const deadline =
        (yield* nowMs) +
        Math.max(
          REACH_SEND_BUDGET_MS,
          options?.timeout ? Duration.toMillis(options.timeout) + REACH_SEND_BUDGET_MS / 2 : 0,
        );
      const work = Effect.gen(function* () {
        // Whether an attempt may have arrived.
        let doubt = false;
        let last: ReachError | undefined;
        for (let tries = 0; ; tries++) {
          if (tries > 0) {
            const delay = stallDelayMs(tries - 1);
            if ((!wait && !doubt) || (yield* nowMs) + delay >= deadline) break;
            yield* Effect.sleep(delay);
            if (doubt) {
              const found = yield* lookUp(machine, send, caller, false);
              if (found === "unsupported") {
                yield* settle;
                return yield* last!;
              }
              if (found === null || found.state === "running") continue;
              if (found.state === "done") {
                yield* settle;
                return found.response;
              }
              if (found.state === "mismatch") {
                yield* settle;
                return yield* refused(`${machine.label} used this request for something else.`);
              }
            }
            // A retry carries no more authority than the turn that asked for it.
            const latest = yield* readSenderTurn(sql, caller.threadId).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (!isSameSender(turn, latest)) {
              if (doubt) yield* outbox.release(requestId, true);
              else yield* settle;
              return yield* refused(
                `The turn that sent this ended before ${machine.label} answered, so it was not sent again.`,
                !doubt,
              );
            }
          }
          const left = Math.max(1000, deadline - (yield* nowMs));
          const tried = yield* attempt(
            machine,
            { requestId, op, input },
            caller,
            {
              ...options,
              ...(options?.timeout
                ? { timeout: Duration.millis(Math.min(Duration.toMillis(options.timeout), left)) }
                : {}),
              ...(tries > 0 ? { fresh: true } : {}),
            },
            MAYBE_ARRIVED,
          );
          if (tried.proof === "answered") {
            yield* settle;
            return tried.answer;
          }
          last = tried.error;
          if (tried.proof === "none") doubt = true;
          else if (tried.proof === "final") {
            if (!doubt) yield* settle;
            break;
          }
        }
        if (!doubt) {
          yield* settle;
          return yield* last!;
        }
        yield* outbox.release(requestId, false);
        return yield* new ReachError({
          kind: last!.kind,
          machineId: machine.id,
          machineLabel: machine.label,
          detail: `${machine.label} has not confirmed this message, so it is unknown whether it arrived. Do not send it again: Control Plane keeps checking and will report the outcome in this thread.`,
        });
      });
      return yield* work.pipe(Effect.onInterrupt(() => outbox.release(requestId, true)));
    });

  /** Something safe to ask twice: again under a new id until the machine answers. */
  const askAgain = (
    machine: ReachMachine,
    op: ReachOp,
    input: unknown,
    caller: { readonly threadId: string; readonly threadTitle: string },
    options: CallOptions | undefined,
  ): Effect.Effect<ReachResponse, ReachError> =>
    Effect.gen(function* () {
      const wait = yield* maybeUp(machine.id);
      const deadline = (yield* nowMs) + STALL_BUDGET_MS;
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
        if (tried.proof === "final" || !wait || (yield* nowMs) + delay >= deadline)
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
      const budget =
        seconds && !options?.timeout ? { ...options, timeout: Duration.seconds(seconds) } : options;
      const refused = (detail: string, unsent?: true) =>
        new ReachError({
          kind: "refused",
          machineId: machine.id,
          machineLabel: machine.label,
          detail,
          ...(unsent ? { unsent } : {}),
        });
      const response =
        repeat === "message" || repeat === "once"
          ? yield* deliver(machine, op, input, caller, budget)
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
      if (!response.ok) return yield* refused(response.error, response.unsent);
      return yield* Schema.decodeUnknownEffect(result)(response.result).pipe(
        Effect.mapError(() => refused(`${machine.label} sent an answer this machine cannot read.`)),
      );
    });

  const resolveSend = (send: OpenSend): Effect.Effect<SendOutcome | null> =>
    Effect.gen(function* () {
      const machine = { id: send.machineId, label: send.machineLabel };
      // Refused from here on, by this side and then by the other: "not delivered" stays true.
      forgetSent(send.requestId);
      const found = yield* lookUp(machine, send, { threadId: "", threadTitle: "" }, true);
      if (found === "unsupported") return { kind: "uncertain" };
      if (found === null || found.state === "running") {
        const age = (yield* nowMs) - Date.parse(send.sentAt);
        return age >= REACH_SEND_GIVE_UP_MS ? { kind: "uncertain" } : null;
      }
      if (found.state === "unknown") return { kind: "not-delivered" };
      if (found.state !== "done") return { kind: "uncertain" };
      if (found.response.ok) return { kind: "delivered" };
      return { kind: "refused", detail: found.response.error };
    });

  const findAssistant = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (assistantCache !== null && nowMs - assistantCache.atMs < ASSISTANT_CACHE_MS) {
      return assistantCache.value;
    }
    const machines = yield* agentMachines.linked;
    let found: Option.Option<RemoteAssistant> = Option.none();
    let unanswered = 0;
    for (const machine of machines) {
      const described = yield* call(
        machine,
        "describe",
        {},
        { threadId: "", threadTitle: "" },
        DescribeResult,
      ).pipe(Effect.option);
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
    healthOf: agentMachines.healthOf,
    self,
    call,
    unsettledSends: outbox.unsettled,
    resolveSend,
    forgetSend: outbox.remove,
    findAssistant,
  } satisfies ReachShape;
});

export const ReachLive = Layer.effect(Reach, make);
