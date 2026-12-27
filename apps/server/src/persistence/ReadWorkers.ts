// @effect-diagnostics nodeBuiltinImport:off globalTimersInEffect:off
/**
 * Experiment only. Runs read transactions on read-only connections outside the main thread.
 *
 * `read(sql)(effect)` lends a worker's connection to everything `effect` does with `sql`, inside
 * one read transaction. Statements need no change. An effect that already runs inside a main
 * transaction stays there, because it may have to see rows that are not committed yet.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeWorker from "node:worker_threads";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import {
  SqlError,
  UnknownError,
  classifySqliteError,
  isSqlError,
} from "effect/unstable/sql/SqlError";

import { READ_WORKER_SOURCE } from "./readWorkerSource.ts";

export interface ReadWorkersOptions {
  readonly filename: string;
  readonly transport: "thread" | "process";
  readonly size: number;
  readonly maxQueue: number;
  readonly timeoutMs: number;
}
interface Request {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly arrays?: boolean;
  readonly bigints?: boolean;
  readonly crash?: boolean;
  readonly begin?: boolean;
}
interface Reply {
  readonly ready?: true;
  readonly id: number;
  readonly rows?: ReadonlyArray<never>;
  readonly error?: { readonly message: string; readonly errcode?: number };
}
type Settle = (result: Effect.Effect<ReadonlyArray<never>, SqlError>) => void;

/** The worker stopped or never started. The read itself was fine, so it may run elsewhere. */
class WorkerGone {
  readonly _tag = "WorkerGone";
}
const gone = () =>
  new SqlError({
    reason: new UnknownError({
      cause: new WorkerGone(),
      message: "Read worker stopped",
      operation: "execute",
    }),
  });
const isGone = (error: unknown) =>
  isSqlError(error) &&
  error.reason._tag === "UnknownError" &&
  error.reason.cause instanceof WorkerGone;
const refused = (message: string) =>
  new SqlError({
    reason: new UnknownError({ cause: new Error(message), message, operation: "execute" }),
  });

export class Slot {
  readonly pending = new Map<number, Settle>();
  readonly started = performance.now();
  readyMs = Number.NaN;
  dead = false;
  private next = 0;
  /** Set when the slot is lent. BEGIN then travels with the first statement. */
  begin = false;
  private readonly post: (message: object) => void;
  private readonly end: () => void;
  readonly pid: number | undefined;
  readonly handle: NodeWorker.Worker | NodeChildProcess.ChildProcess;
  private readonly onGone: (slot: Slot) => void;
  constructor(
    options: ReadWorkersOptions,
    onReady: (slot: Slot) => void,
    onGone: (slot: Slot) => void,
  ) {
    this.onGone = onGone;
    if (options.transport === "thread") {
      const worker = new NodeWorker.Worker(READ_WORKER_SOURCE, {
        eval: true,
        workerData: { filename: options.filename },
        execArgv: [],
        name: "cp-read",
      });
      worker.unref();
      this.handle = worker;
      this.post = (message) => worker.postMessage(message);
      this.end = () => void worker.terminate();
    } else {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", READ_WORKER_SOURCE], {
        env: {
          PATH: process.env.PATH ?? "",
          ELECTRON_RUN_AS_NODE: "1",
          CP_READ_WORKER_DB: options.filename,
        },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        serialization: "advanced",
      });
      this.handle = child;
      this.pid = child.pid;
      this.post = (message) => void child.send(message);
      this.end = () => void child.kill("SIGKILL");
    }
    this.handle.on("message", (reply: Reply) => {
      if (reply.ready) {
        this.readyMs = performance.now() - this.started;
        onReady(this);
        return;
      }
      const settle = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      settle?.(
        reply.error === undefined
          ? Effect.succeed(reply.rows!)
          : Effect.fail(
              new SqlError({
                reason: classifySqliteError(
                  Object.assign(new Error(reply.error.message), reply.error),
                  { message: "Failed to execute statement", operation: "execute" },
                ),
              }),
            ),
      );
    });
    this.handle.on("error", () => this.fail());
    this.handle.on("exit", () => this.fail());
  }
  fail() {
    if (this.dead) return;
    this.dead = true;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const settle of pending) settle(Effect.fail(gone()));
    this.onGone(this);
  }
  /** A thread finishes its current statement first. Nothing waits for it here. */
  kill() {
    this.end();
    this.fail();
  }
  /** Statements run in order, so nobody has to wait for the end of the transaction. */
  commit() {
    if (!this.dead && !this.begin) this.post({ id: -1, sql: "COMMIT", params: [] });
    this.begin = false;
  }
  request(request: Request, timeoutMs: number, onTimeout: () => void) {
    return Effect.callback<ReadonlyArray<never>, SqlError>((resume) => {
      if (this.dead) return resume(Effect.fail(gone()));
      const id = this.next++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resume(Effect.fail(refused(`Read stopped after ${timeoutMs} ms`)));
        onTimeout();
        this.kill();
      }, timeoutMs);
      this.pending.set(id, (result) => {
        clearTimeout(timer);
        resume(result);
      });
      this.post({ id, ...request, begin: this.begin });
      this.begin = false;
      // Interrupted callers leave the statement running, so the worker cannot be lent again yet.
      return Effect.sync(() => {
        clearTimeout(timer);
        if (this.pending.delete(id)) this.kill();
      });
    });
  }
}

export const makeReadWorkers = (options: ReadWorkersOptions) =>
  Effect.gen(function* () {
    const stats = {
      reads: 0,
      fallbacks: 0,
      retries: 0,
      crashes: 0,
      timeouts: 0,
      refused: 0,
      startMs: [] as number[],
    };
    const idle: Slot[] = [];
    const slots = new Set<Slot>();
    const waiting: Array<(slot: Slot | null) => void> = [];
    let failures = 0;
    let retryAt = 0;
    let closed = false;
    const offer = (slot: Slot) => {
      const next = waiting.shift();
      if (next) next(slot);
      else idle.push(slot);
    };
    const spawn = () => {
      if (closed) return;
      const slot: Slot = new Slot(
        options,
        (ready) => {
          stats.startMs.push(ready.readyMs);
          offer(ready);
        },
        (lost) => {
          slots.delete(lost);
          const at = idle.indexOf(lost);
          if (at >= 0) idle.splice(at, 1);
          if (closed) return;
          stats.crashes++;
          failures++;
          // Three losses without a finished read in between: rest for 30 s, on the main connection.
          if (failures >= 3) {
            retryAt = Date.now() + 30_000;
            for (const wake of waiting.splice(0)) wake(null);
            setTimeout(() => {
              failures = 2;
              while (slots.size < options.size) spawn();
            }, 30_000).unref();
          } else spawn();
        },
      );
      slots.add(slot);
    };
    for (let i = 0; i < options.size; i++) spawn();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        for (const wake of waiting.splice(0)) wake(null);
        for (const slot of slots) slot.kill();
      }),
    );

    const take = Effect.callback<Slot | null, SqlError>((resume) => {
      if (closed) return resume(Effect.fail(gone()));
      if (Date.now() < retryAt) return resume(Effect.succeed(null));
      const slot = idle.shift();
      if (slot) return resume(Effect.succeed(slot));
      if (waiting.length >= options.maxQueue) {
        stats.refused++;
        return resume(Effect.fail(refused("Too many reads are waiting")));
      }
      const wake = (value: Slot | null) => resume(Effect.succeed(value));
      waiting.push(wake);
      return Effect.sync(() => {
        const at = waiting.indexOf(wake);
        if (at >= 0) waiting.splice(at, 1);
      });
    });
    const connection = (slot: Slot): Connection => {
      const run = (sql: string, params: ReadonlyArray<unknown> = [], arrays = false) =>
        Effect.withFiber<ReadonlyArray<never>, SqlError>((fiber) =>
          slot.request(
            {
              sql,
              params,
              arrays,
              bigints: Boolean(Context.get(fiber.context, SqlClient.SafeIntegers)),
            },
            options.timeoutMs,
            () => {
              stats.timeouts++;
            },
          ),
        );
      return {
        execute: (sql, params, transform) =>
          transform ? Effect.map(run(sql, params), transform) : run(sql, params),
        executeRaw: (sql, params) => run(sql, params),
        executeValues: (sql, params) => run(sql, params, true),
        executeValuesUnprepared: (sql, params) => run(sql, params, true),
        executeUnprepared: (sql, params, transform) =>
          transform ? Effect.map(run(sql, params), transform) : run(sql, params),
        executeStream: () => Stream.die(new Error("Read workers do not stream")),
      };
    };
    const read =
      (sql: SqlClient.SqlClient) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SqlError, R> =>
        Effect.flatMap(Effect.serviceOption(sql.transactionService), (inside) => {
          const onMain = sql.withTransaction(effect);
          if (Option.isSome(inside)) return onMain;
          const attempt: Effect.Effect<A, E | SqlError, R> = Effect.acquireUseRelease(
            take,
            (slot) => {
              // Workers are off or resting. A read that a worker already started never comes here,
              // because whatever stopped the worker would then hold the main thread.
              if (slot === null) {
                stats.fallbacks++;
                return onMain;
              }
              const conn = connection(slot);
              slot.begin = true;
              return Effect.provideService(effect, sql.transactionService, [conn, 0]).pipe(
                Effect.onExit(() => Effect.sync(() => slot.commit())),
                Effect.tap(() =>
                  Effect.sync(() => {
                    failures = 0;
                    stats.reads++;
                  }),
                ),
              );
            },
            (slot) =>
              Effect.sync(() => {
                if (slot && !slot.dead) offer(slot);
              }),
          );
          return Effect.catchIf(attempt, isGone, (error) => {
            if (closed) return Effect.fail(error);
            stats.retries++;
            return attempt;
          });
        });
    return { read, stats, slots, idle };
  });

export class ReadWorkers extends Context.Service<
  ReadWorkers,
  Effect.Success<ReturnType<typeof makeReadWorkers>>
>()("t3/persistence/ReadWorkers") {}
export const readWorkersLayer = (options: ReadWorkersOptions) =>
  Layer.effect(ReadWorkers, makeReadWorkers(options));
