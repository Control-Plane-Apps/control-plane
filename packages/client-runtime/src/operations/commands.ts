import {
  CommandId,
  isProposedTask,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type ClientOrchestrationCommand,
} from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  type EnvironmentRpcFailure,
  type EnvironmentRpcSuccess,
  EnvironmentRpcUnavailableError,
  isRpcClientError,
  RECONNECT_REQUEST_GRACE_MS,
  request,
  subscribe,
} from "../rpc/client.ts";
import { SOCKET_LIVENESS_TIMEOUT_MS } from "../rpc/liveness.ts";

type CommandType = ClientOrchestrationCommand["type"];
type CommandOf<T extends CommandType> = Extract<ClientOrchestrationCommand, { readonly type: T }>;
type CommandInput<T extends CommandType> = Omit<
  CommandOf<T>,
  "type" | "commandId" | "createdAt"
> & {
  readonly commandId?: CommandId;
} & ("createdAt" extends keyof CommandOf<T>
    ? {
        readonly createdAt?: CommandOf<T>["createdAt"];
      }
    : {});

export type CreateProjectInput = CommandInput<"project.create">;
export type UpdateProjectInput = CommandInput<"project.meta.update">;
export type ReorderProjectInput = CommandInput<"project.reorder">;
export type DeleteProjectInput = CommandInput<"project.delete">;
export type AutomateProjectStatusInput = CommandInput<"project.status.automate">;
export type DismissProjectStatusInput = CommandInput<"project.status.dismiss">;
export type CreateTaskInput = CommandInput<"task.create"> & { readonly reserved?: boolean };
export type UpdateTaskInput = CommandInput<"task.update">;
export type DeleteTaskInput = CommandInput<"task.delete">;
export type RespondToTaskProposalInput = CommandInput<"task.proposal.respond">;
export type HandOffTaskInput = CommandInput<"task.handoff">;
export type SetTaskIntentInput = CommandInput<"task.intent.set">;
export type UndoAssistantTurnInput = CommandInput<"task.undo-turn">;
export type CreateThreadInput = CommandInput<"thread.create">;
export type DeleteThreadInput = CommandInput<"thread.delete">;
export type ArchiveThreadInput = CommandInput<"thread.archive">;
export type UnarchiveThreadInput = CommandInput<"thread.unarchive">;
export type SettleThreadInput = CommandInput<"thread.settle">;
export type UnsettleThreadInput = CommandInput<"thread.unsettle">;
export type SnoozeThreadInput = CommandInput<"thread.snooze">;
export type UnsnoozeThreadInput = CommandInput<"thread.unsnooze">;
export type PinThreadInput = CommandInput<"thread.pin">;
export type UnpinThreadInput = CommandInput<"thread.unpin">;
export type ReorderPinnedThreadInput = CommandInput<"thread.pin.reorder">;
export type ReorderActiveThreadInput = CommandInput<"thread.active.reorder">;
export type UpdateThreadMetadataInput = CommandInput<"thread.meta.update">;
export type LinkThreadPullRequestInput = CommandInput<"thread.pull-request.link">;
export type UnlinkThreadPullRequestInput = CommandInput<"thread.pull-request.unlink">;
export type SetThreadRuntimeModeInput = CommandInput<"thread.runtime-mode.set">;
export type SetThreadInteractionModeInput = CommandInput<"thread.interaction-mode.set">;
export type StartThreadTurnInput = CommandInput<"thread.turn.start">;
export type InterruptThreadTurnInput = CommandInput<"thread.turn.interrupt">;
export type RespondToThreadApprovalInput = CommandInput<"thread.approval.respond">;
export type RespondToThreadUserInputInput = CommandInput<"thread.user-input.respond">;
export type DismissThreadUserInputInput = CommandInput<"thread.user-input.dismiss">;
export type RevertThreadCheckpointInput = CommandInput<"thread.checkpoint.revert"> & {
  readonly restoreFiles?: boolean;
};
export type StopThreadSessionInput = CommandInput<"thread.session.stop">;

type DispatchTag = typeof ORCHESTRATION_WS_METHODS.dispatchCommand;
type CommandEffect = Effect.Effect<
  EnvironmentRpcSuccess<DispatchTag>,
  EnvironmentRpcFailure<DispatchTag> | EnvironmentRpcUnavailableError,
  Crypto.Crypto | EnvironmentSupervisor
>;

function commandId(input: { readonly commandId?: CommandId }) {
  return Effect.gen(function* () {
    if (input.commandId !== undefined) {
      return input.commandId;
    }
    const crypto = yield* Crypto.Crypto;
    return yield* crypto.randomUUIDv4.pipe(Effect.orDie, Effect.map(CommandId.make));
  });
}

function timestampedCommandMetadata(input: {
  readonly commandId?: CommandId;
  readonly createdAt?: string;
}) {
  return Effect.all({
    commandId: commandId(input),
    createdAt:
      input.createdAt === undefined
        ? DateTime.now.pipe(Effect.map(DateTime.formatIso))
        : Effect.succeed(input.createdAt),
  });
}

function dispatch(command: ClientOrchestrationCommand) {
  return request(ORCHESTRATION_WS_METHODS.dispatchCommand, command);
}

export const createProject: (input: CreateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createProject",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "project.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const updateProject: (input: UpdateProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.meta.update",
    commandId: yield* commandId(input),
  });
});

export const reorderProject: (input: ReorderProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.reorder",
    commandId: yield* commandId(input),
  });
});

/** The user's opt-in to go with a decision's recommendation at its deadline. */
export const automateProjectStatus: (input: AutomateProjectStatusInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.automateProjectStatus")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "project.status.automate",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

/** The user checks a finished Status row off, or undoes it. */
export const dismissProjectStatus: (input: DismissProjectStatusInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.dismissProjectStatus",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "project.status.dismiss",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

function taskCommand<
  T extends
    | "task.create"
    | "task.update"
    | "task.delete"
    | "task.proposal.respond"
    | "task.handoff"
    | "task.intent.set"
    | "task.undo-turn",
>(type: T) {
  return Effect.fn(`EnvironmentCommands.${type}`)(function* (input: CommandInput<T>) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type,
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    } as unknown as ClientOrchestrationCommand);
  }) as (input: CommandInput<T>) => CommandEffect;
}

/** The server's shell right now, waiting out a reconnect; none if it does not answer in time. */
const readShell = Effect.fn("EnvironmentCommands.readShell")(function* (timeout: Duration.Input) {
  // Right after a drop this can still reach the closed session, which interrupts it.
  return yield* subscribe(
    ORCHESTRATION_WS_METHODS.subscribeShell,
    {},
    { restartAfter: "250 millis" },
  ).pipe(
    Stream.filter((item) => item.kind === "snapshot"),
    Stream.map((item) => item.snapshot),
    Stream.runHead,
    Effect.timeoutOption(timeout),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none()),
  );
});

/** The user's own task writes. Coordinators can only propose, through their MCP tool. */
const dispatchTaskCreate = taskCommand("task.create");
export const createTask = Effect.fn("EnvironmentCommands.createTask")(function* ({
  reserved,
  ...input
}: CreateTaskInput) {
  if (!reserved) return yield* dispatchTaskCreate(input);
  // Every device and relaunch presents the same receipt for the reserved task.
  return yield* dispatchTaskCreate({
    ...input,
    commandId: CommandId.make(`status-task:${input.taskId}`),
  }).pipe(
    Effect.catch((failure) =>
      Effect.gen(function* () {
        // Task Sync may already have applied the task here, without a local create receipt.
        const current = yield* readShell("4 seconds");
        if (Option.isSome(current) && current.value.tasks?.some((task) => task.id === input.taskId))
          return { sequence: current.value.snapshotSequence };
        return yield* Effect.fail(failure);
      }),
    ),
  );
});
export const updateTask = taskCommand("task.update");
export const deleteTask = taskCommand("task.delete");

const isDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isUnavailableError = Schema.is(EnvironmentRpcUnavailableError);
const sendProposalAnswer = taskCommand("task.proposal.respond");

/**
 * How long one send of an answer may go without a response: waiting out a
 * reconnect, then noticing that the new connection is dead too. Past that the
 * server is connected but not answering. With one resend and a check of the
 * task list after each, an answer settles in about 130 seconds at worst.
 */
const PROPOSAL_ANSWER_TIMEOUT_MS = RECONNECT_REQUEST_GRACE_MS + SOCKET_LIVENESS_TIMEOUT_MS;

/**
 * Adds or dismisses a proposed task. An answer that already took effect counts
 * as done: its response can be lost with the connection, and a second tap is
 * refused by the server because the proposal no longer waits. So a refused or
 * unconfirmed answer is checked against the server's own task list, which works
 * whatever the server's version. When that list cannot be read either, the
 * failure says the answer may have gone through.
 *
 * A send that is never answered is ended, so later answers are not queued
 * behind it. The server may still apply it, which is safe: a resend shares its
 * command id, and only the first answer to a suggestion ever takes effect.
 */
export const respondToTaskProposal = Effect.fn("EnvironmentCommands.respondToTaskProposal")(
  function* (input: RespondToTaskProposalInput) {
    // Every send shares one command id, so the server applies it at most once.
    const command = { ...input, ...(yield* timestampedCommandMetadata(input)) };
    const unknown = new OrchestrationDispatchCommandError({
      message: "This could not be confirmed, so it may have gone through. It is safe to try again.",
    });
    const answer = (resend: boolean): CommandEffect =>
      sendProposalAnswer(command).pipe(
        // Unconfirmed, the same as a session that closes mid-request.
        Effect.timeoutOrElse({
          duration: PROPOSAL_ANSWER_TIMEOUT_MS,
          orElse: () => Effect.interrupt,
        }),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const error = Cause.squash(cause);
            // The first send may have landed even when the second cannot go out.
            if (!resend && isUnavailableError(error)) return yield* unknown;
            // A session that closes mid-request fails it or interrupts it.
            const unconfirmed = isRpcClientError(error) || Cause.hasInterruptsOnly(cause);
            if (!unconfirmed && !isDispatchCommandError(error)) {
              return yield* Effect.failCause(cause);
            }
            const shell = yield* readShell(RECONNECT_REQUEST_GRACE_MS);
            if (Option.isSome(shell) && shell.value.tasks !== undefined) {
              const { tasks, snapshotSequence: sequence } = shell.value;
              const task = tasks.find((entry) => entry.id === input.taskId);
              if (task === undefined) {
                if (!input.accept) return { sequence };
                return yield* new OrchestrationDispatchCommandError({
                  message:
                    "This suggestion was dismissed, withdrawn or deleted, so it was not added.",
                });
              }
              if (!isProposedTask(task)) {
                if (input.accept) return { sequence };
                return yield* new OrchestrationDispatchCommandError({
                  message:
                    "This suggestion was already added to your tasks. Delete the task if you don't want it.",
                });
              }
              if (!unconfirmed) return yield* Effect.failCause(cause);
              if (resend) return yield* answer(false);
            }
            return yield* unknown;
          }),
        ),
      );
    return yield* answer(true);
  },
);
export const handOffTask = taskCommand("task.handoff");
export const setTaskIntent = taskCommand("task.intent.set");
/** Undoes every task change the Assistant made in one turn of its thread. */
export const undoAssistantTurn = taskCommand("task.undo-turn");

export const deleteProject: (input: DeleteProjectInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.deleteProject",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "project.delete",
    commandId: yield* commandId(input),
  });
});

export const createThread: (input: CreateThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.createThread",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.create",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const deleteThread: (input: DeleteThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.deleteThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.delete",
    commandId: yield* commandId(input),
  });
});

export const archiveThread: (input: ArchiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.archiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.archive",
    commandId: yield* commandId(input),
  });
});

export const unarchiveThread: (input: UnarchiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unarchiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unarchive",
    commandId: yield* commandId(input),
  });
});

export const settleThread: (input: SettleThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.settleThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.settle",
    commandId: yield* commandId(input),
  });
});

export const unsettleThread: (input: UnsettleThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unsettleThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unsettle",
    commandId: yield* commandId(input),
  });
});

export const snoozeThread: (input: SnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.snoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.snooze",
    commandId: yield* commandId(input),
  });
});

export const unsnoozeThread: (input: UnsnoozeThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unsnoozeThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unsnooze",
    commandId: yield* commandId(input),
  });
});

export const pinThread: (input: PinThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.pinThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.pin",
    commandId: yield* commandId(input),
  });
});

export const unpinThread: (input: UnpinThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.unpinThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.unpin",
    commandId: yield* commandId(input),
  });
});

export const reorderPinnedThread: (input: ReorderPinnedThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderPinnedThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.pin.reorder",
    commandId: yield* commandId(input),
  });
});

export const reorderActiveThread: (input: ReorderActiveThreadInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.reorderActiveThread",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.active.reorder",
    commandId: yield* commandId(input),
  });
});

export const updateThreadMetadata: (input: UpdateThreadMetadataInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.updateThreadMetadata",
)(function* (input) {
  return yield* dispatch({
    ...input,
    type: "thread.meta.update",
    commandId: yield* commandId(input),
  });
});

export const linkThreadPullRequest: (input: LinkThreadPullRequestInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.linkThreadPullRequest")(function* (input) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.link",
      commandId: yield* commandId(input),
    });
  });

export const unlinkThreadPullRequest: (input: UnlinkThreadPullRequestInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.unlinkThreadPullRequest")(function* (input) {
    return yield* dispatch({
      ...input,
      type: "thread.pull-request.unlink",
      commandId: yield* commandId(input),
    });
  });

export const setThreadRuntimeMode: (input: SetThreadRuntimeModeInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.setThreadRuntimeMode",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.runtime-mode.set",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const setThreadInteractionMode: (input: SetThreadInteractionModeInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.setThreadInteractionMode")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.interaction-mode.set",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

const TURN_RESEND_DELAY_MS = 500;
/** A reconnect over a slow link takes several round trips, so well past one request's own wait. */
const TURN_RESEND_WINDOW_MS = 30_000;

/**
 * Sends a message. When the connection drops before the server answers, the
 * same command goes out again on the next one: the server handles a command id
 * once and answers a repeat with the first result, so it cannot arrive twice.
 * A send that creates its thread is not repeated, since that is a separate step
 * which would run again. A caller that names its own command id, like the
 * phone's outbox, does its own retries.
 */
export const startThreadTurn: (input: StartThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.startThreadTurn",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  const send = dispatch({
    ...input,
    type: "thread.turn.start",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
  if (input.commandId !== undefined) return yield* send;
  let giveUpAt: number | null = null;
  const attempt: CommandEffect = send.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const error = Cause.squash(cause);
        // A session that closes mid-request fails it or interrupts it.
        const unconfirmed = isRpcClientError(error) || Cause.hasInterruptsOnly(cause);
        // Never sent at all, or refused at once: it was certainly not accepted.
        if (!unconfirmed && giveUpAt === null) return yield* Effect.failCause(cause);
        const now = yield* Clock.currentTimeMillis;
        giveUpAt ??= input.bootstrap ? now : now + TURN_RESEND_WINDOW_MS;
        // A refused repeat says nothing about the copy that was lost before it.
        const refused = !unconfirmed && !isUnavailableError(error);
        if (refused || now >= giveUpAt) {
          const { target } = yield* EnvironmentSupervisor;
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: target.environmentId,
            message: `The connection to ${target.label} dropped, so this message may have been sent. Check the conversation before sending it again.`,
          });
        }
        yield* Effect.sleep(TURN_RESEND_DELAY_MS);
        return yield* attempt;
      }),
    ),
  );
  return yield* attempt;
});

export const interruptThreadTurn: (input: InterruptThreadTurnInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.interruptThreadTurn",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.turn.interrupt",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});

export const respondToThreadApproval: (input: RespondToThreadApprovalInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadApproval")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.approval.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const respondToThreadUserInput: (input: RespondToThreadUserInputInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.respondToThreadUserInput")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.user-input.respond",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const dismissThreadUserInput: (input: DismissThreadUserInputInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.dismissThreadUserInput")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    return yield* dispatch({
      ...input,
      type: "thread.user-input.dismiss",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const revertThreadCheckpoint: (input: RevertThreadCheckpointInput) => CommandEffect =
  Effect.fn("EnvironmentCommands.revertThreadCheckpoint")(function* (input) {
    const metadata = yield* timestampedCommandMetadata(input);
    const { restoreFiles, ...command } = input;
    return yield* dispatch({
      ...command,
      type: restoreFiles === false ? "thread.conversation.revert" : "thread.checkpoint.revert",
      commandId: metadata.commandId,
      createdAt: metadata.createdAt,
    });
  });

export const stopThreadSession: (input: StopThreadSessionInput) => CommandEffect = Effect.fn(
  "EnvironmentCommands.stopThreadSession",
)(function* (input) {
  const metadata = yield* timestampedCommandMetadata(input);
  return yield* dispatch({
    ...input,
    type: "thread.session.stop",
    commandId: metadata.commandId,
    createdAt: metadata.createdAt,
  });
});
