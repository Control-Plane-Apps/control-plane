import type { ProjectId } from "@cp/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

/** Why the chosen status model cannot be used right now, before any request is sent. */
export class StatusModelBlocked extends Schema.TaggedError<StatusModelBlocked>()(
  "StatusModelBlocked",
  {
    problem: Schema.Literals(["signed-out", "unavailable", "unsupported", "unanswered"]),
    /** Absent when nothing is chosen and there is no provider to fall back on. */
    provider: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `The status model is ${this.problem}.`;
  }
}

/** The model did its part. The board or the choice of model moved while it was answering. */
export class StatusUpdateInterrupted extends Schema.TaggedError<StatusUpdateInterrupted>()(
  "StatusUpdateInterrupted",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export type StatusProblem = StatusModelBlocked["problem"] | "allowance";
const isBlocked = Schema.is(StatusModelBlocked);
const isInterrupted = Schema.is(StatusUpdateInterrupted);
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const allowance =
  /usage.?limit|rate.?limit|quota|too many requests|\b429\b|credit balance|out of (?:extra )?(?:usage|credits)|hit your (?:[\w-]+ ){0,2}limit|limit reached|resource.?exhausted|insufficient (?:credits|balance|funds)|payment required/i;
const signedOut =
  /not (?:logged|signed) in|\/login\b|(?:log|sign) ?in again|unauthenticated|unauthori[sz]ed|\b401\b|authentication (?:failed|required|error)|(?:invalid|expired) (?:api key|token|credentials)|(?:api key|token|credentials|session) (?:is |has |have )?(?:invalid|expired)|re-?authenticate/i;

// Provider errors arrive wrapped, with the useful text in an inner cause.
function errorText(error: unknown) {
  const text: string[] = [];
  let next = error;
  for (let depth = 0; depth < 8 && next !== undefined && next !== null; depth++) {
    if (typeof next === "string") {
      text.push(next);
      break;
    }
    if (typeof next !== "object") break;
    const value = next;
    for (const key of ["name", "message", "detail", "providerMessage", "code"]) {
      const part: unknown = Reflect.get(value, key);
      if (typeof part === "string" || typeof part === "number") text.push(String(part));
    }
    const data: unknown = Reflect.get(value, "data");
    if (isRecord(data) && typeof data.message === "string") text.push(data.message);
    next = Reflect.get(value, "cause");
  }
  return text.join("\n");
}

/** Undefined when the failure says nothing about the model. */
export function statusProblem(cause: Cause.Cause<unknown>): StatusProblem | undefined {
  if (Cause.hasInterruptsOnly(cause)) return;
  const error = Cause.squash(cause);
  if (isInterrupted(error)) return;
  if (isBlocked(error)) return error.problem;
  const text = errorText(error);
  // The rest of such an error can quote the reply.
  if (/invalid structured output|SchemaError/.test(text)) return "unanswered";
  if (allowance.test(text)) return "allowance";
  if (signedOut.test(text)) return "signed-out";
  return "unanswered";
}

/** Fixed wording only. A provider's own error text never reaches the board. */
export function statusPausedText(problem: StatusProblem, provider: string, machine: string) {
  const paused = "Status updates are paused: ";
  const another = "pick another model for status updates in Settings, General.";
  switch (problem) {
    case "signed-out":
      return `${paused}${provider} isn't signed in on ${machine}. Sign in under Settings, Providers.`;
    case "allowance":
      return `${paused}the ${provider} allowance is used up. They resume when it renews, or ${another}`;
    case "unavailable":
      return `${paused}${provider} isn't available on ${machine}. Check it under Settings, Providers, or ${another}`;
    case "unsupported":
      return `${paused}${provider} can't write them with its current setup on ${machine}. In that case, ${another}`;
    case "unanswered":
      return `${paused}${provider} isn't answering properly on ${machine}. Control Plane keeps trying. You can also ${another}`;
  }
}

const seconds = [30, 60, 120, 300, 600];
type Health = {
  failures: number;
  /** What was chosen and how it was signed in when it failed. */
  key: string | undefined;
  problem: StatusProblem | undefined;
  retryAt: number;
  paused: string | undefined;
};

/** Tracks the failing boards only. A healthy board has no entry. */
export function statusModelHealth(show: (id: ProjectId, paused: string | undefined) => void) {
  const boards = new Map<ProjectId, Health>();
  return {
    failed(
      id: ProjectId,
      at: number,
      key: string | undefined,
      problem: StatusProblem | undefined,
      text: string | undefined,
    ) {
      const before = boards.get(id);
      // Another choice starts over. A failure that is not the model's own only waits.
      const failures = before && before.key === key ? before.failures + 1 : 1;
      const certain = problem === "signed-out" || problem === "allowance";
      const paused =
        problem === undefined
          ? before?.paused
          : text && (certain || (failures > 1 && before?.problem !== undefined))
            ? text
            : before?.key === key
              ? before?.paused
              : undefined;
      boards.set(id, {
        failures,
        key,
        problem: problem ?? before?.problem,
        retryAt: at + seconds[Math.min(failures, seconds.length) - 1]! * 1000,
        paused,
      });
      if (paused !== before?.paused) show(id, paused);
    },
    clear(id: ProjectId) {
      const before = boards.get(id);
      boards.delete(id);
      if (before?.paused) show(id, undefined);
    },
    waiting: () => [...boards.keys()],
    /** Try again on schedule, or at once when the choice or its sign-in changed. */
    due(id: ProjectId, at: number, key: string | undefined) {
      const board = boards.get(id);
      return !!board && (board.key !== key || at >= board.retryAt);
    },
  };
}
