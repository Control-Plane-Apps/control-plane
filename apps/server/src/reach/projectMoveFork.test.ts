import { expect, it } from "@effect/vitest";
import { ProjectId, type RepositoryIdentity } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { peerProject } from "../agentMachines/testFixtures.ts";
import { moveOriginKey } from "../project/moveOriginKey.ts";
import { checkoutOptions, matchMoveProject } from "./projectCheckoutSelection.ts";

const fork = "github.com/example/fork";
const parent = "github.com/example/parent";
function checkout(id: string, canonicalKey: string, origin?: string | null) {
  const repositoryIdentity: RepositoryIdentity = {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: origin === undefined ? "origin" : "upstream",
      remoteUrl: "https://" + canonicalKey + ".git",
    },
    ...(origin !== undefined ? { moveOriginKey: origin } : {}),
  };
  return {
    ...peerProject,
    id: ProjectId.make(id),
    workspaceRoot: "/synthetic/" + id,
    repositoryIdentity,
  };
}

it.effect("uses the same fork for picker and automatic selection without changing grouping", () =>
  Effect.gen(function* () {
    const source = checkout("source", parent, fork);
    const target = checkout("target", fork);
    const other = checkout("other", parent, "github.com/other/fork");
    const upstream = checkout("parent", parent);
    const options = yield* checkoutOptions([
      source,
      target,
      other,
      upstream,
      checkout("invalid", parent, null),
    ]);
    expect(options.map((option) => option.repository)).toEqual([
      fork,
      fork,
      "github.com/other/fork",
      parent,
    ]);
    expect(source.repositoryIdentity.canonicalKey).toBe(parent);
    expect(matchMoveProject(source, [other, upstream]).kind).toBe("missing");
    expect(matchMoveProject(source, [target, other, upstream])).toEqual({
      kind: "matched",
      projectId: target.id,
    });
    expect(matchMoveProject(target, [source]).kind).toBe("matched");
    expect(
      matchMoveProject(source, [target, { ...checkout("copy", fork), title: "Other" }]).kind,
    ).toBe("ambiguous");
  }),
);

it("accepts exact hosted fetch identities without exposing unrelated URL data", () => {
  expect(moveOriginKey("git@github.com:Example/Fork.git")).toBe(fork);
  expect(moveOriginKey("https://github.com/example/fork.git")).toBe(fork);
  expect(moveOriginKey("ssh://git@github.com/example/fork")).toBe(fork);
  for (const url of [
    "../example/fork",
    "https://user@host/org/name",
    "ssh://git@host:9000/org/name",
    "https://host/other/../org/name",
    "https://host/org/name?query",
  ])
    expect(moveOriginKey(url)).toBeNull();
});
