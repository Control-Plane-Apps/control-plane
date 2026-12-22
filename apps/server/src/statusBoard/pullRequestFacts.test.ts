import { isStatusProgress } from "@cp/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestFacts, type PullRequestState } from "./pullRequestFacts.ts";

const open: PullRequestState = { state: "open", isDraft: false };
const texts = (previous: PullRequestState | null, current: PullRequestState | null) =>
  pullRequestFacts(previous, current).map((fact) => fact.text);

describe("pullRequestFacts", () => {
  it("names each change once, in words the board shows", () => {
    const draft = { ...open, isDraft: true };
    const merged: PullRequestState = { ...open, state: "merged", checksState: "failing" };
    const cases: [PullRequestState | null, PullRequestState | null, string[]][] = [
      [null, null, []],
      [open, null, []],
      [null, open, ["A pull request is open."]],
      [null, draft, ["A draft pull request is open."]],
      [draft, open, ["The pull request is ready for review."]],
      [open, draft, []],
      [open, { ...open, reviewDecision: "approved" }, ["The pull request is approved."]],
      [
        open,
        { ...open, reviewDecision: "changes-requested" },
        ["The review asked for changes to the pull request."],
      ],
      [open, { ...open, checksState: "failing" }, ["The pull request's checks are failing."]],
      [open, { ...open, checksState: "pending" }, []],
      // A merge is the whole story, whatever the checks said.
      [open, merged, ["The pull request is merged."]],
      [merged, merged, []],
      [open, { ...open, state: "closed" }, ["The pull request was closed without merging."]],
      [{ ...open, state: "closed" }, open, ["The pull request was reopened."]],
      [open, open, []],
    ];
    for (const [previous, current, expected] of cases) {
      expect(texts(previous, current)).toEqual(expected);
      for (const text of expected) expect(isStatusProgress(text)).toBe(true);
    }
  });

  it("stays true on a line with several pull requests", () => {
    const states: PullRequestState[] = [
      { ...open, state: "merged" },
      { ...open, state: "closed" },
      { ...open, reviewDecision: "approved", checksState: "failing" },
      { ...open, reviewDecision: "changes-requested", checksState: "passing" },
      { ...open, reviewDecision: "review-required" },
    ];
    const said = [
      ...states.flatMap((state) => pullRequestFacts(open, state, true)),
      ...pullRequestFacts({ ...open, state: "closed" }, open, true),
      ...pullRequestFacts({ ...open, isDraft: true }, open, true),
    ];
    expect(said).toHaveLength(9);
    for (const { text } of said) {
      expect(text).toMatch(/one of the pull requests/i);
      expect(isStatusProgress(text)).toBe(true);
    }
  });

  it("asks for another review only after the line said approved", () => {
    const approved: PullRequestState = { ...open, reviewDecision: "approved" };
    expect(pullRequestFacts(approved, { ...open, reviewDecision: "review-required" })).toEqual([
      {
        aspect: "review",
        state: "needed",
        text: "The pull request needs review again.",
        after: "approved",
      },
    ]);
    // A host that does not report reviews says nothing about them.
    expect(pullRequestFacts(approved, open)).toEqual([]);
  });

  it("only calls checks passing again after the line said they failed", () => {
    const [fact] = pullRequestFacts(
      { ...open, checksState: "pending" },
      { ...open, checksState: "passing" },
    );
    expect(fact).toMatchObject({ state: "passing", after: "failing" });
    expect(isStatusProgress(fact!.text)).toBe(true);
  });
});
