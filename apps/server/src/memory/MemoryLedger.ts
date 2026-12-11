// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as Reader from "./ledgerReader.ts";
import { LedgerWriter, type RecordInput, type WriteResult } from "./ledgerWriter.ts";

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
  readonly keepProposal: (
    id: string,
    decidedBy: string,
  ) => Effect.Effect<WriteResult, MemoryLedgerError>;
  readonly dropProposal: (
    id: string,
    decidedBy: string,
  ) => Effect.Effect<{ commit: string }, MemoryLedgerError>;
  readonly readIndex: (indexScope: string) => Effect.Effect<string, MemoryLedgerError>;
  /** The writer itself, for sync. Opened on first call. */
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

export const makeForRoot = (root: string) =>
  Effect.gen(function* () {
    let opened: Promise<LedgerWriter> | null = null;
    const open = () => {
      if (!opened) {
        const writer = new LedgerWriter({ root });
        opened = writer.open().then(
          () => writer,
          (cause) => {
            opened = null;
            throw cause;
          },
        );
      }
      return opened;
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (!opened) return;
        const writer = await opened.catch(() => null);
        await writer?.close();
      }),
    );
    const writer = attempt("open ledger", open);
    return {
      root,
      writer,
      record: (input) => attempt("record", async () => (await open()).record(input)),
      keepProposal: (id, decidedBy) =>
        attempt("keep", async () => (await open()).keepProposal(id, decidedBy)),
      dropProposal: (id, decidedBy) =>
        attempt("drop", async () => (await open()).dropProposal(id, decidedBy)),
      recall: (options) => attempt("recall", () => Reader.recall(root, options)),
      readIndex: (indexScope) => attempt("read index", () => Reader.readIndex(root, indexScope)),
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
