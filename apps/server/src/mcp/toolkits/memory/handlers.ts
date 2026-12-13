// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { OrchestrationThreadShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as MemoryLedger from "../../../memory/MemoryLedger.ts";
import { projectSlugOf, scopesForProject } from "../../../memory/schema.ts";
import {
  type DecisionContext,
  planAccept,
  planDrop,
  planWrite,
  type WriteRequest,
} from "../../../memory/writePolicy.ts";
import {
  type MemoryDecisionResult,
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

  const threadProjectSlug = (thread: OrchestrationThreadShell) =>
    snapshots.getProjectShellById(thread.projectId).pipe(
      Effect.map((project) => (Option.isSome(project) ? projectSlugOf(project.value) : null)),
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
    const projectSlug = yield* threadProjectSlug(thread);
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

  const decisionContext = Effect.fn("MemoryToolkit.decisionContext")(function* () {
    const thread = yield* requireThread();
    const userMessages = yield* userMessagesOf(thread);
    return {
      threadId: thread.id,
      userMessages,
      recordedBy: `${thread.title} (${thread.modelSelection.model})`,
    } satisfies DecisionContext;
  });

  const requireProposal = Effect.fn("MemoryToolkit.requireProposal")(function* (id: string) {
    const found = yield* ledger.find(id).pipe(Effect.mapError(ledgerFailed));
    if (!found || found.location !== "inbox") {
      const where = found
        ? ` It is ${found.location === "live" ? "current" : found.location}.`
        : "";
      return yield* new MemoryInvalidInputError({
        detail: `No proposal ${id} in the inbox.${where}`,
      });
    }
    return found.memory;
  });

  return MemoryToolkit.of({
    memory_recall: (input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread();
        const projectSlug = yield* threadProjectSlug(thread);
        const scopes = input.scope
          ? [input.scope.trim().toLowerCase()]
          : scopesForProject(projectSlug);
        if (
          !scopes.every((scope) =>
            scopesForProject(projectSlug).some(
              (base) => scope === base || scope.startsWith(base + "/"),
            ),
          )
        ) {
          return yield* new MemoryInvalidInputError({
            detail: "Recall is limited to global and this thread's Project.",
          });
        }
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
            notes: hit.notes,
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
    memory_inbox: (input) =>
      Effect.gen(function* () {
        yield* requireThread();
        const scope = input.scope?.trim().toLowerCase();
        const proposals = yield* ledger.listProposals.pipe(Effect.mapError(ledgerFailed));
        return {
          proposals: proposals
            .filter((p) => !scope || p.scope === scope || p.scope.startsWith(`${scope}/`))
            .map((p) => ({
              id: p.id,
              title: p.title,
              type: p.type,
              scope: p.scope,
              validFrom: p.validFrom,
              ...(p.source ? { source: p.source } : {}),
              ...(p.recordedBy ? { recordedBy: p.recordedBy } : {}),
              body: p.body,
            })),
        };
      }),
    memory_accept: (input) =>
      Effect.gen(function* () {
        const context = yield* decisionContext();
        yield* requireProposal(input.id);
        const plan = planAccept(input.quote, context);
        if (!plan.ok) return yield* new MemoryInvalidInputError({ detail: plan.reason });
        const result = yield* ledger
          .keepProposal(input.id, { decidedBy: plan.decidedBy, quote: plan.quote })
          .pipe(Effect.mapError(ledgerFailed));
        return {
          id: result.memory.id,
          status: "current",
          path: NodePath.join(ledger.root, result.memory.path),
          superseded: result.superseded,
          note: "Kept as current. Every agent sees it from its next session.",
        } satisfies MemoryDecisionResult;
      }),
    memory_drop: (input) =>
      Effect.gen(function* () {
        const context = yield* decisionContext();
        const proposal = yield* requireProposal(input.id);
        const plan = planDrop(
          { quote: input.quote, duplicateOf: input.duplicate_of },
          proposal,
          context,
        );
        if (!plan.ok) return yield* new MemoryInvalidInputError({ detail: plan.reason });
        const result = yield* ledger
          .dropProposal(input.id, {
            decidedBy: plan.decidedBy,
            reason: input.reason,
            quote: plan.quote,
            duplicateOf: input.duplicate_of,
            requireExactDuplicate: plan.requireExactDuplicate,
          })
          .pipe(Effect.mapError(ledgerFailed));
        return {
          id: input.id,
          status: "dropped",
          path: NodePath.join(ledger.root, result.memory.path),
          superseded: [],
          note: "Dropped. It stays in dropped/ for history and is never shown to agents.",
        } satisfies MemoryDecisionResult;
      }),
  });
});

export const MemoryToolkitHandlersLive = MemoryToolkit.toLayer(make);
