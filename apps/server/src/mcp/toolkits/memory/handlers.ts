// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { OrchestrationThreadShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import { scopesForProject, slugifyProject } from "../../../memory/schema.ts";
import { planWrite, type WriteRequest } from "../../../memory/writePolicy.ts";
import {
  MemoryInvalidInputError,
  MemoryLedgerFailedError,
  MemoryThreadNotFoundError,
  MemoryToolkit,
  type MemoryWriteResult,
} from "./tools.ts";

const make = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const ledger = yield* MemoryLedger.MemoryLedger;

  const ledgerFailed = (cause: { readonly message: string }) =>
    new MemoryLedgerFailedError({ detail: cause.message });

  const requireThread = Effect.fn("MemoryToolkit.requireThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("memory");
    const thread = yield* snapshots
      .getThreadShellById(scope.threadId)
      .pipe(Effect.mapError(ledgerFailed));
    if (Option.isNone(thread)) {
      return yield* new MemoryThreadNotFoundError({ threadId: scope.threadId });
    }
    return thread.value;
  });

  const projectSlugOf = (thread: OrchestrationThreadShell) =>
    snapshots.getProjectShellById(thread.projectId).pipe(
      Effect.map((project) =>
        Option.isSome(project) ? slugifyProject(project.value.title) : null,
      ),
      Effect.mapError(ledgerFailed),
    );

  const userMessagesOf = (thread: OrchestrationThreadShell) =>
    snapshots.getThreadDetailById(thread.id).pipe(
      Effect.map((detail) =>
        Option.isSome(detail)
          ? detail.value.messages
              .filter((message) => message.role === "user")
              .map((message) => message.text)
          : [],
      ),
      Effect.mapError(ledgerFailed),
    );

  const write = Effect.fn("MemoryToolkit.write")(function* (request: WriteRequest) {
    const thread = yield* requireThread();
    const projectSlug = yield* projectSlugOf(thread);
    const userMessages = request.origin === "user" ? yield* userMessagesOf(thread) : [];
    const plan = yield* Effect.try({
      try: () =>
        planWrite(request, {
          threadId: thread.id,
          projectSlug,
          userMessages,
          recordedBy: `${thread.title} (${thread.modelSelection.model})`,
        }),
      catch: (cause) => new MemoryInvalidInputError({ detail: (cause as Error).message }),
    });
    const result = yield* ledger.record(plan.record).pipe(Effect.mapError(ledgerFailed));
    return {
      id: result.memory.id,
      status: result.memory.status === "current" ? "current" : "proposed",
      scope: result.memory.scope,
      path: NodePath.join(ledger.root, result.memory.path),
      superseded: result.superseded,
      redacted: result.redacted,
      note:
        result.redacted.length > 0
          ? `${plan.note} Removed ${result.redacted.length} secret(s) before saving.`
          : plan.note,
    } satisfies MemoryWriteResult;
  });

  return MemoryToolkit.of({
    memory_recall: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread();
        const projectSlug = yield* projectSlugOf(thread);
        const scopes = input.scope
          ? [input.scope.trim().toLowerCase()]
          : scopesForProject(projectSlug);
        const hits = yield* ledger
          .recall({
            query: input.query,
            scopes,
            ...(input.types ? { types: input.types } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          .pipe(Effect.mapError(ledgerFailed));
        return {
          scopes,
          hits: hits.map((hit) => ({
            id: hit.id,
            title: hit.title,
            type: hit.type,
            scope: hit.scope,
            validFrom: hit.validFrom,
            path: NodePath.join(ledger.root, hit.path),
            body: hit.body,
          })),
        };
      }),
    memory_record: (input) => write(input),
    memory_supersede: (input) =>
      input.supersedes.length === 0
        ? Effect.fail(new MemoryInvalidInputError({ detail: "Pass the ids to supersede." }))
        : write(input),
  });
});

export const MemoryToolkitHandlersLive = MemoryToolkit.toLayer(make);
