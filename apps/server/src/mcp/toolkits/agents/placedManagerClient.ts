import type { OrchestrationThreadShell, RemoteManagerIdentity } from "@cp/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { verifiedRemoteManager } from "../../../agentMachines/remoteManager.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { Reach, type ReachShape } from "../../../reach/Reach.ts";
import type {
  PlacedManagerOperation,
  PlacedManagerRequest,
} from "../../../reach/placedManagerProtocol.ts";
import { McpInvocationContext, requireMcpCapability } from "../../McpInvocationContext.ts";
import { PlacedManagerAuthority } from "./placedManagerAuthority.ts";
import {
  type AgentCreateInput,
  AgentCreateResult,
  type AgentListInput,
  AgentListResult,
  type AgentReadInput,
  AgentReadResult,
  type AgentSettleInput,
  AgentSettleResult,
  type AgentStopInput,
  AgentStopResult,
  type AgentToolError,
  AgentToolFailedError,
  AgentsUnavailableError,
} from "./tools.ts";

/**
 * What a home without separate instructions says when a send is refused only for lack of them:
 * its one refusal for everything, or a refusal about the report that started the turn.
 * An update helps with these, not with an archived worker or a hold.
 */
const needsInstructions =
  /Only a one-off agent you manage can receive this request|Sending it again in this turn will not help|another message is waiting for you/;

export const callManagerHome = <A, I>(
  reach: ReachShape,
  thread: OrchestrationThreadShell,
  home: RemoteManagerIdentity,
  operation: PlacedManagerOperation,
  result: Schema.Codec<A, I>,
  onRecording?: (requestId: string) => Effect.Effect<void, SqlError>,
) =>
  Effect.gen(function* () {
    if (thread.archivedAt || thread.settledAt || !thread.pinnedAt)
      return yield* new AgentsUnavailableError();
    const machine = (yield* reach.machines).find((m) => m.id === home.machineId);
    if (!machine)
      return yield* new AgentsUnavailableError({
        detail: `This machine has no return link to the manager's home (${home.machineId}). Check Settings > Connections > Agent machines.`,
      });
    const request: PlacedManagerRequest = {
      action: "manage",
      threadId: thread.id,
      projectId: thread.projectId,
      createdAt: thread.createdAt,
      homeProjectId: home.projectId,
      creatorThreadId: home.creatorThreadId,
      operation,
    };
    return yield* reach
      .call(
        machine,
        "agent.peers",
        request,
        { threadId: thread.id, threadTitle: thread.title },
        result,
        { fresh: true, timeout: Duration.minutes(2), ...(onRecording ? { onRecording } : {}) },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new AgentToolFailedError({
              detail:
                cause.unsent &&
                operation.op === "send" &&
                operation.input.instruction &&
                reach.managerInstructionsFor?.(machine.id) === false &&
                needsInstructions.test(cause.detail)
                  ? `${cause.detail}${cause.detail.includes("Nothing was sent.") ? "" : " Nothing was sent."} ${machine.label} runs an older Control Plane, which takes only one answer to each report of a worker, and no new work in that turn. Update Control Plane on ${machine.label}. Until then, a first answer to a report can still go out with as set to answer.`
                  : cause.detail,
              ...(cause.unsent ? { unsent: true } : {}),
            }),
        ),
      );
  });

type Handler<Input, Result> = (input: Input) => Effect.Effect<Result, AgentToolError>;
export interface ManagerHandlers {
  readonly cp_agent_create: Handler<AgentCreateInput, AgentCreateResult>;
  readonly cp_agent_list: Handler<AgentListInput, AgentListResult>;
  readonly cp_agent_read: Handler<AgentReadInput, AgentReadResult>;
  readonly cp_agent_stop: Handler<AgentStopInput, AgentStopResult>;
  readonly cp_agent_settle: Handler<AgentSettleInput, AgentSettleResult>;
}

/** Only these five tools cross the link. All other handlers retain their local capability checks. */
export const wrapPlacedManagerHandlers = <H extends ManagerHandlers>(handlers: H) =>
  Effect.gen(function* () {
    const snapshots = yield* ProjectionSnapshotQuery;
    const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    const reach = yield* Reach;
    const route =
      <Input, Result, Encoded>(
        local: Handler<Input, Result>,
        operation: (input: Input) => PlacedManagerOperation,
        schema: Schema.Codec<Result, Encoded>,
      ): Handler<Input, Result> =>
      (input) =>
        Effect.gen(function* () {
          if (Option.isSome(yield* Effect.serviceOption(PlacedManagerAuthority)))
            return yield* local(input);
          const invocation = yield* Effect.serviceOption(McpInvocationContext);
          if (Option.isNone(invocation)) return yield* new AgentsUnavailableError();
          const { threadId } = yield* requireMcpCapability("agents").pipe(
            Effect.provideService(McpInvocationContext, invocation.value),
          );
          if (!sql) return yield* local(input);
          const thread = Option.getOrNull(
            yield* snapshots
              .getThreadShellById(threadId)
              .pipe(Effect.mapError(() => new AgentsUnavailableError())),
          );
          if (!thread?.pinnedAt) return yield* local(input);
          const home = yield* verifiedRemoteManager(sql, threadId);
          if (!home) return yield* local(input);
          return yield* callManagerHome(reach, thread, home, operation(input), schema);
        });
    return {
      ...handlers,
      cp_agent_create: route(
        handlers.cp_agent_create,
        (input) => ({ op: "create", input }),
        AgentCreateResult,
      ),
      cp_agent_list: route(
        handlers.cp_agent_list,
        (input) => ({ op: "list", input }),
        AgentListResult,
      ),
      cp_agent_read: route(
        handlers.cp_agent_read,
        (input) => ({ op: "read", input }),
        AgentReadResult,
      ),
      cp_agent_stop: route(
        handlers.cp_agent_stop,
        (input) => ({ op: "stop", input }),
        AgentStopResult,
      ),
      cp_agent_settle: route(
        handlers.cp_agent_settle,
        (input) => ({ op: "settle", input }),
        AgentSettleResult,
      ),
    };
  });
