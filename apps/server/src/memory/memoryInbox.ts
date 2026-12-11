import type { MemoryInboxInput, MemoryInboxResult } from "@t3tools/contracts";
import { MemoryInboxError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { listCurrent } from "./ledgerReader.ts";
import type { MemoryLedgerShape } from "./MemoryLedger.ts";
import { isExactDuplicate } from "./schema.ts";

// Fork-owned. The apps' Keep or Drop for Memory Ledger proposals. Only Nick
// uses this (the RPC needs an operator session), so his press is the
// decision: no quote is needed, unlike the agents' memory_accept/memory_drop.

export const APP_DECIDER = "Nick (Control Plane app)";
export const APP_DROP_REASON = "Dropped by Nick in Control Plane";

const failed = (cause: { readonly message: string }) =>
  new MemoryInboxError({ detail: cause.message });

const listView = (ledger: MemoryLedgerShape) =>
  Effect.gen(function* () {
    const proposals = yield* ledger.listProposals.pipe(Effect.mapError(failed));
    const current = yield* Effect.tryPromise({
      try: () => listCurrent(ledger.root),
      catch: (cause) => new MemoryInboxError({ detail: String(cause) }),
    });
    return {
      proposals: proposals.map((proposal) => {
        const duplicate = current.find((memory) => isExactDuplicate(proposal, memory));
        return {
          id: proposal.id,
          type: proposal.type,
          scope: proposal.scope,
          title: proposal.title,
          body: proposal.body,
          proposedOn: proposal.validFrom,
          ...(proposal.recordedBy ? { proposedBy: proposal.recordedBy } : {}),
          ...(duplicate ? { duplicateOf: duplicate.id } : {}),
        };
      }),
    } satisfies MemoryInboxResult;
  });

export const manageMemoryInbox = (
  ledger: MemoryLedgerShape,
  input: MemoryInboxInput,
): Effect.Effect<MemoryInboxResult, MemoryInboxError> =>
  Effect.gen(function* () {
    switch (input.action) {
      case "list":
        break;
      case "keep":
        yield* ledger
          .keepProposal(input.id, { decidedBy: APP_DECIDER })
          .pipe(Effect.mapError(failed));
        break;
      case "drop":
        yield* ledger
          .dropProposal(input.id, {
            decidedBy: APP_DECIDER,
            reason: input.reason?.trim() || APP_DROP_REASON,
          })
          .pipe(Effect.mapError(failed));
        break;
    }
    return yield* listView(ledger);
  });
