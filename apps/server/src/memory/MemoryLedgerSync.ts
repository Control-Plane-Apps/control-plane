import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Reach, type ReachMachine } from "../reach/Reach.ts";
import { MEMORY_SYNC_MAX_BYTES, MemorySyncResult } from "../reach/reachProtocol.ts";
import { forkParked } from "../serverActivation.ts";
import { MemoryLedger } from "./MemoryLedger.ts";

// Fork-owned. Keeps the Memory Ledger the same on every linked machine. Each
// machine has its own ledger and its own single writer. A machine that has
// linked others drives a round with each of them: it sends its bundle over the
// existing reach link, the other machine merges it with its own writer and
// answers with its bundle, and this one merges that. With the MacBook linked
// to the mini and NickPC, every round leaves all three with the same memories.

export const MEMORY_SYNC_INTERVAL = Duration.minutes(10);
const FIRST_SYNC_DELAY = Duration.minutes(1);
const SYNC_CALL_TIMEOUT = Duration.minutes(2);
const SYNC_CALLER = { threadId: "", threadTitle: "Memory Ledger sync" };

export const syncWith = Effect.fn("MemoryLedgerSync.syncWith")(function* (machine: ReachMachine) {
  const ledger = yield* MemoryLedger;
  const reach = yield* Reach;
  const bundle = yield* ledger.createBundle;
  if (bundle.byteLength > MEMORY_SYNC_MAX_BYTES) {
    return yield* Effect.logWarning("Memory Ledger is too large to sync in one bundle", {
      bytes: bundle.byteLength,
    });
  }
  const answer = yield* reach.call(
    machine,
    "memory.sync",
    { bundle: bundle.toString("base64") },
    SYNC_CALLER,
    MemorySyncResult,
    { timeout: SYNC_CALL_TIMEOUT },
  );
  const merged = yield* ledger.mergeBundle(Buffer.from(answer.bundle, "base64"), machine.label);
  if (answer.commit !== null || merged.commit !== null) {
    yield* Effect.logInfo("Memory Ledger synced", {
      machine: machine.label,
      sent: answer.commit !== null,
      received: merged.commit !== null,
      resolved: merged.resolved,
    });
  }
});

/** One round with every linked machine. A machine that fails is tried again next round. */
export const syncRound = Effect.gen(function* () {
  const reach = yield* Reach;
  for (const machine of yield* reach.machines) {
    yield* syncWith(machine).pipe(
      Effect.catch((error) =>
        Effect.logDebug("Memory Ledger sync skipped a machine", {
          machine: machine.label,
          detail: error.message,
        }),
      ),
    );
  }
});

export const MemoryLedgerSyncLive = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* forkParked(
      Effect.gen(function* () {
        yield* Effect.sleep(FIRST_SYNC_DELAY);
        while (true) {
          yield* syncRound;
          yield* Effect.sleep(MEMORY_SYNC_INTERVAL);
        }
      }),
    );
  }),
);
