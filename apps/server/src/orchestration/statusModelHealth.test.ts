import { ProjectId, TextGenerationError } from "@cp/contracts";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import {
  StatusModelBlocked,
  statusModelHealth,
  statusPausedText,
  statusProblem,
  StatusUpdateInterrupted,
} from "./statusModelHealth.ts";

const failure = (detail: string, cause?: unknown) =>
  statusProblem(
    Cause.fail(new TextGenerationError({ operation: "generateThreadTitle", detail, cause })),
  );

it("tells a used-up allowance and a lost sign-in apart from other failures", () => {
  for (const text of [
    "Claude could not produce an isolated answer (exit code 1): You've hit your weekly limit.",
    "usageLimitExceeded: You have used all of it.",
    "HTTP 429 Too Many Requests",
    "RESOURCE_EXHAUSTED",
    "Your credit balance is too low",
  ])
    expect(failure(text), text).toBe("allowance");
  for (const text of [
    "Claude could not produce an isolated answer (exit code 1): Not logged in. Please run /login",
    "401 Unauthorized",
    "Your session has expired",
    "Please sign in again.",
  ])
    expect(failure(text), text).toBe("signed-out");
  for (const text of [
    "Antigravity text generation timed out.",
    "Muse Code text generation failed. Check Muse login and availability on this Control Plane server host.",
  ])
    expect(failure(text), text).toBe("unanswered");
  // Wrapped by the provider, and by the SDK it uses.
  expect(failure("Muse failed.", { cause: new Error("Usage limit reached") })).toBe("allowance");
  expect(failure("OpenCode failed.", { data: { message: "Invalid API key" } })).toBe("signed-out");
  // A rejected reply can quote anything, including a report about limits.
  expect(failure("Muse returned invalid structured output.", new Error("rate limit work"))).toBe(
    "unanswered",
  );
});

it("blames the model only for its own failures", () => {
  expect(statusProblem(Cause.interrupt(1))).toBeUndefined();
  expect(
    statusProblem(
      Cause.fail(new StatusUpdateInterrupted({ reason: "changed", cause: "rate limit" })),
    ),
  ).toBeUndefined();
  expect(
    statusProblem(Cause.fail(new StatusModelBlocked({ problem: "signed-out", provider: "Muse" }))),
  ).toBe("signed-out");
});

it("shows a certain problem at once and an uncertain one when it repeats, each only once", () => {
  const id = ProjectId.make("p");
  const shown: (string | undefined)[] = [];
  const health = statusModelHealth((_, text) => shown.push(text));
  health.failed(id, 0, "claude", "unanswered", "No answer.");
  expect(shown).toEqual([]);
  health.failed(id, 0, "claude", "unanswered", "No answer.");
  health.failed(id, 0, "claude", "unanswered", "No answer.");
  expect(shown).toEqual(["No answer."]);
  // Something other than the model failed: keep what is known.
  health.failed(id, 0, "claude", undefined, undefined);
  expect(shown).toEqual(["No answer."]);
  health.failed(id, 0, "claude", "allowance", "Used up.");
  expect(shown).toEqual(["No answer.", "Used up."]);
  // A new choice gets a fresh start.
  health.failed(id, 0, "codex", "unanswered", "Codex: no answer.");
  expect(shown).toEqual(["No answer.", "Used up.", undefined]);
  health.failed(id, 0, "codex", "signed-out", "Codex: signed out.");
  health.clear(id);
  health.clear(id);
  expect(shown.slice(3)).toEqual(["Codex: signed out.", undefined]);
  expect(health.waiting()).toEqual([]);
});

it("spaces retries out, and tries at once when the choice or sign-in changes", () => {
  const id = ProjectId.make("p");
  const health = statusModelHealth(() => {});
  let at = 0;
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    health.failed(id, at, "claude", "unanswered", "No answer.");
    let wait = 0;
    while (!health.due(id, at + wait, "claude")) wait += 5_000;
    waits.push(wait / 1000);
    at += wait;
  }
  expect(waits).toEqual([30, 60, 120, 300, 600, 600, 600]);
  health.failed(id, at, "claude", "unanswered", "No answer.");
  expect(health.due(id, at, "claude")).toBe(false);
  expect(health.due(id, at, "claude, signed in")).toBe(true);
});

it("says what is wrong, where, and what to do, without dashes", () => {
  for (const problem of [
    "signed-out",
    "allowance",
    "unavailable",
    "unsupported",
    "unanswered",
  ] as const) {
    const text = statusPausedText(problem, "Claude", "Studio");
    expect(text).toMatch(/^Status updates are paused: .*Claude.*Settings/);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  }
  expect(statusPausedText("signed-out", "Claude", "Studio")).toBe(
    "Status updates are paused: Claude isn't signed in on Studio. Sign in under Settings, Providers.",
  );
});
