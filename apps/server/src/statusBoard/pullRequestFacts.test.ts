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
      [open, { ...open, reviewDecision: "review-required" }, []],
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

  it("only calls checks passing again after the line said they failed", () => {
    const [fact] = pullRequestFacts(
      { ...open, checksState: "pending" },
      { ...open, checksState: "passing" },
    );
    expect(fact).toMatchObject({ state: "passing", after: "failing" });
    expect(isStatusProgress(fact!.text)).toBe(true);
  });
});
