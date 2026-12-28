// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as Reader from "./ledgerReader.ts";
import {
  type DropDecision,
  type KeepDecision,
  LedgerWriter,
  pendingProposals,
  type RecordInput,
  type WriteResult,
} from "./ledgerWriter.ts";
import type { LedgerMemory } from "./schema.ts";

// Fork-owned. The Memory Ledger as a server service: the one writer for this
// machine, opened on first use at <stateDir>/memory (so dev and tests never
// touch the real ledger), and the read helpers bound to that root.

export const LEDGER_DIR = "memory";

export class MemoryLedgerError extends Schema.TaggedError<MemoryLedgerError>()(
  "MemoryLedgerError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface MemoryLedgerShape {
  readonly root: string;
  readonly record: (input: RecordInput) => Effect.Effect<WriteResult, MemoryLedgerError>;
  readonly recall: (
    options: Reader.RecallOptions,
  ) => Effect.Effect<ReadonlyArray<Reader.RecallHit>, MemoryLedgerError>;
  /** Proposals waiting for Keep or Drop, newest first. */
  readonly listProposals: Effect.Effect<ReadonlyArray<LedgerMemory>, MemoryLedgerError>;
  /** Where a memory is: live, inbox, archive or dropped. */
  readonly find: (
    id: string,
  ) => Effect.Effect<
    { memory: LedgerMemory; location: Reader.MemoryLocation } | null,
    MemoryLedgerError
  >;
  readonly keepProposal: (
    id: string,
    decision: KeepDecision,
  ) => Effect.Effect<WriteResult, MemoryLedgerError>;
  readonly dropProposal: (
    id: string,
    decision: DropDecision,
  ) => Effect.Effect<{ commit: string; memory: LedgerMemory }, MemoryLedgerError>;
  readonly readIndex: (indexScope: string) => Effect.Effect<string, MemoryLedgerError>;
  /** This ledger as a git bundle, for a linked machine. */
  readonly createBundle: Effect.Effect<Buffer, MemoryLedgerError>;
  /** Merges a linked machine's bundle; commit is where this ledger moved to, or null when nothing was new. */
  readonly mergeBundle: (
    bundle: Uint8Array,
    peerLabel: string,
  ) => Effect.Effect<{ commit: string | null; resolved: ReadonlyArray<string> }, MemoryLedgerError>;
  /** The writer itself. Leases the folder only during operations. */
  readonly writer: Effect.Effect<LedgerWriter, MemoryLedgerError>;
}

export class MemoryLedger extends Context.Service<MemoryLedger, MemoryLedgerShape>()(
  "t3/memory/MemoryLedger",
) {}

const attempt = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new MemoryLedgerError({
        detail: cause instanceof Error ? cause.message : `${what} failed`,
        cause,
      }),
  });

/**
 * One writer per ledger folder in this process, shared by every layer that
 * provides the service (MCP routes, reach host, sync loop), and closed when
 * the last of them is released.
 */
const sharedWriters = new Map<string, { writer: LedgerWriter; refs: number }>();

export const makeForRoot = (root: string) =>
  Effect.gen(function* () {
    const entry = sharedWriters.get(root) ?? { writer: new LedgerWriter({ root }), refs: 0 };
    sharedWriters.set(root, entry);
    entry.refs++;
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (--entry.refs === 0) {
          sharedWriters.delete(root);
          await entry.writer.close();
        }
      }),
    );
    const writer = Effect.succeed(entry.writer);
    return {
      root,
      writer,
      record: (input) => attempt("record", async () => entry.writer.record(input)),
      listProposals: attempt("list proposals", () => pendingProposals(root)),
      find: (id) => attempt("find", () => Reader.findById(root, id)),
      keepProposal: (id, decision) =>
        attempt("keep", async () => entry.writer.keepProposal(id, decision)),
      dropProposal: (id, decision) =>
        attempt("drop", async () => entry.writer.dropProposal(id, decision)),
      recall: (options) => attempt("recall", () => Reader.recall(root, options)),
      readIndex: (indexScope) => attempt("read index", () => Reader.readIndex(root, indexScope)),
      createBundle: attempt("bundle", async () => entry.writer.createBundle()),
      mergeBundle: (bundle, peerLabel) =>
        attempt("merge", async () => entry.writer.mergeBundle(bundle, peerLabel)),
    } satisfies MemoryLedgerShape;
  });

export const layer = Layer.effect(
  MemoryLedger,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* makeForRoot(NodePath.join(config.stateDir, LEDGER_DIR));
  }),
);

export const layerForRoot = (root: string) => Layer.effect(MemoryLedger, makeForRoot(root));
