import * as Effect from "effect/Effect";
import { isWaitingResult } from "./waitingResult.ts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

export const drainEnabled = (config: {
  readonly mode: string;
  readonly independentService?: boolean | undefined;
}) => config.mode === "desktop" && config.independentService === true;

// The bridge alone may retire requests or deliver queued sends. Read its strict
// inventory under the same generation fence as the database idle check.
export function linkedQueueIdle(
  records: readonly {
    readonly threadId: string;
    readonly state: string;
    readonly inFlight: unknown;
    readonly queuedSends: readonly {
      readonly messageId: string;
      readonly baselineTurnId?: unknown;
    }[];
  }[],
) {
  return records.every(
    (record) =>
      record.state !== "pending" &&
      record.inFlight === null &&
      record.queuedSends.every((send) => isWaitingResult(record.threadId, send, record.state)),
  );
}

export const drainingMessage = "The agent service is draining. Retry after it resumes.";

type DrainResult = "drained" | "blocked";
// The probe may yield to an admission, including one that finishes before the
// probe returns. Compare the generation and close admission in one JS turn.
export class ServiceDrain {
  private generation = 0;
  private active = 0;
  private frozen = false;
  private probing = false;
  private closed = false;
  private readonly waiting = new Set<() => void>();
  private readonly idle: () => Promise<boolean>;

  constructor(idle: () => Promise<boolean>) {
    this.idle = idle;
  }

  /** True from the start of a drain attempt until the service resumes. */
  get draining() {
    return this.frozen || this.probing;
  }

  enter() {
    if (this.frozen) return undefined;
    this.generation++;
    this.active++;
    return () => {
      this.active--;
    };
  }

  // A provider can emit unsolicited events. Keep the stream backpressured
  // across a successful drain instead of dropping an event on a later resume.
  observe<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const done = this.enter();
      if (done) return work.pipe(Effect.ensuring(Effect.sync(done)));
      return Effect.callback<void>((resume) => {
        const wake = () => resume(Effect.void);
        if (!this.frozen) wake();
        else this.waiting.add(wake);
        return Effect.sync(() => {
          this.waiting.delete(wake);
        });
      }).pipe(Effect.andThen(this.observe(work)));
    });
  }

  async resume(): Promise<void> {
    if (this.closed) return;
    this.generation++;
    this.frozen = false;
    for (const wake of this.waiting) wake();
    this.waiting.clear();
  }

  close() {
    this.closed = true;
    this.generation++;
  }

  async drain(): Promise<DrainResult> {
    if (this.closed) return "blocked";
    if (this.frozen) return "drained";
    if (this.probing || this.active !== 0) return "blocked";
    this.probing = true;
    const generation = this.generation;
    try {
      if (!(await this.idle()) || generation !== this.generation || this.active !== 0)
        return "blocked";
      this.frozen = true;
      return "drained";
    } catch {
      return "blocked";
    } finally {
      this.probing = false;
    }
  }
}

// Only the independent desktop server registers process-local control callbacks.
let current: ServiceDrain | undefined;
export const serviceDrain = () => current;

export function admit<A, E, R, F>(work: Effect.Effect<A, E, R>, refused: () => F) {
  return Effect.suspend((): Effect.Effect<A, E | F, R> => {
    if (!current) return work;
    const done = current.enter();
    return done ? work.pipe(Effect.ensuring(Effect.sync(done))) : Effect.fail(refused());
  });
}

export function registerDrain(idle: () => Promise<boolean>) {
  if (current) throw new Error("Service drain already installed");
  const control = new ServiceDrain(idle);
  current = control;
  return () => {
    control.close();
    if (current === control) current = undefined;
  };
}

export const installDrain = <E>(idle: Effect.Effect<boolean, E>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const unregister = registerDrain(() =>
        Effect.runPromise(idle.pipe(Effect.timeout("5 seconds")), { signal: controller.signal }),
      );
      return () => {
        unregister();
        controller.abort();
      };
    }),
    (close) => Effect.sync(close),
  );

// The binding stores the last send. Completion is recorded in projection_turns
// and does not necessarily clear the binding's activeTurnId.
export const persistedIdle = (sql: SqlClient.SqlClient) =>
  sql`
  SELECT 1 WHERE
    EXISTS (SELECT 1 FROM project_move_writers)
    OR EXISTS (SELECT 1 FROM projection_thread_sessions
      WHERE status IN ('starting','running') OR active_turn_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM projection_turns WHERE state NOT IN ('completed','interrupted','error'))
    OR EXISTS (SELECT 1 FROM projection_pending_approvals WHERE status = 'pending')
    OR EXISTS (SELECT 1 FROM provider_session_runtime p
      WHERE p.status = 'starting' OR (
        json_extract(p.runtime_payload_json, '$.activeTurnId') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM projection_turns t WHERE t.thread_id = p.thread_id
          AND t.turn_id = json_extract(p.runtime_payload_json, '$.activeTurnId')
          AND t.state IN ('completed', 'interrupted', 'error'))))
`.pipe(Effect.map((rows) => rows.length === 0));

// PubSub publication precedes admission to a drainable worker. Keep a
// reservation across that gap. A lost subscriber must leave the service busy.
function handoff() {
  const pending = new WeakMap<object, () => void>();
  return {
    publish(event: object) {
      const release = current?.enter();
      if (release) pending.set(event, release);
    },
    received(event: object) {
      pending.get(event)?.();
      pending.delete(event);
    },
  };
}
export const commands = handoff();
export const runtime = handoff();
export const checkpoints = handoff();
export function published(event: { type: string }) {
  if (!current) return;
  if (event.type === "thread.turn-start-requested") commands.publish(event);
  if (
    event.type === "thread.turn-start-requested" ||
    event.type === "thread.message-sent" ||
    event.type === "thread.checkpoint-revert-requested"
  )
    checkpoints.publish(event);
}
export function publishedRuntime(event: { type: string }) {
  if (!current) return;
  runtime.publish(event);
  if (["turn.started", "turn.completed", "turn.aborted", "session.exited"].includes(event.type))
    checkpoints.publish(event);
}

// Reserve in the parent. A child may not be scheduled until after worker.drain.
export const forkTracked = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    if (!current) return Effect.forkScoped(work);
    const release = current.enter();
    return Effect.forkScoped(
      release ? work.pipe(Effect.ensuring(Effect.sync(release))) : current.observe(work),
    );
  });
