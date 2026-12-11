// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { findById } from "./ledgerReader.ts";
import * as MemoryLedger from "./MemoryLedger.ts";
import { APP_DECIDER, manageMemoryInbox } from "./memoryInbox.ts";

const base = { type: "preference" as const, scope: "global", recordedBy: "Assistant (model)" };

const withLedger = <A, E>(use: (ledger: MemoryLedger.MemoryLedgerShape) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "memory-inbox-"))),
    (root) => Effect.flatMap(MemoryLedger.makeForRoot(root), use),
    (root) => Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true })),
  ).pipe(Effect.scoped);

describe("memory inbox RPC", () => {
  it.effect("lists proposals with their duplicates, then keeps and drops from the app", () =>
    withLedger((ledger) =>
      Effect.gen(function* () {
        const current = yield* ledger.record({
          ...base,
          title: "No em dashes",
          body: "Never.",
          status: "current",
        });
        const dup = yield* ledger.record({
          ...base,
          title: "No em dashes",
          body: "Never.",
          status: "proposed",
        });
        const fresh = yield* ledger.record({
          ...base,
          title: "Plain rows",
          body: "Rows.",
          status: "proposed",
        });
        const listed = yield* manageMemoryInbox(ledger, { action: "list" });
        expect(listed.proposals.map((p) => `${p.id}:${p.duplicateOf ?? "-"}`).toSorted()).toEqual(
          [`${dup.memory.id}:${current.memory.id}`, `${fresh.memory.id}:-`].toSorted(),
        );
        expect(listed.proposals[0]?.proposedBy).toBe("Assistant (model)");

        const afterDrop = yield* manageMemoryInbox(ledger, { action: "drop", id: dup.memory.id });
        expect(afterDrop.proposals.map((p) => p.id)).toEqual([fresh.memory.id]);
        const dropped = yield* Effect.promise(() => findById(ledger.root, dup.memory.id));
        expect(dropped?.location).toBe("dropped");
        expect(dropped?.memory.decidedBy).toBe(APP_DECIDER);

        const afterKeep = yield* manageMemoryInbox(ledger, {
          action: "keep",
          id: fresh.memory.id,
        });
        expect(afterKeep.proposals).toEqual([]);
        const kept = yield* Effect.promise(() => findById(ledger.root, fresh.memory.id));
        expect(kept?.location).toBe("live");
        expect(kept?.memory.decidedBy).toBe(APP_DECIDER);

        const missing = yield* manageMemoryInbox(ledger, {
          action: "keep",
          id: fresh.memory.id,
        }).pipe(Effect.flip);
        expect(missing._tag).toBe("MemoryInboxError");
      }),
    ),
  );
});
