import {
  AgentMachinesError,
  type CoordinatorCheckoutOption,
  type OrchestrationProjectShell,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { actualPath, workspaceRootsOverlap } from "./projectWorkspacePaths.ts";

export const moveRepositoryKey = (identity: RepositoryIdentity) =>
  identity.moveOriginKey === undefined ? identity.canonicalKey : (identity.moveOriginKey ?? "");

// Automatic moves cannot disambiguate by title. An explicit selection still
// has to pass both physical checkout proofs and the empty-target checks.
export function matchMoveProject(
  source: Pick<OrchestrationProjectShell, "repositoryIdentity">,
  peers: readonly Pick<OrchestrationProjectShell, "id" | "repositoryIdentity" | "assistant">[],
) {
  const key = source.repositoryIdentity && moveRepositoryKey(source.repositoryIdentity);
  const matches = peers.filter(
    (peer) =>
      key &&
      peer.repositoryIdentity &&
      moveRepositoryKey(peer.repositoryIdentity) === key &&
      !peer.assistant?.archivedAt &&
      peer.assistant?.scope !== "global",
  );
  return matches.length === 1
    ? { kind: "matched" as const, projectId: matches[0]!.id }
    : { kind: matches.length ? ("ambiguous" as const) : ("missing" as const) };
}

const overlapReason = "The checkout overlaps another registered Project workspace.";
const resolve = (root: string) =>
  Effect.tryPromise({
    try: () => actualPath(root),
    catch: () =>
      new AgentMachinesError({ detail: "Could not verify the registered workspace path." }),
  });

export const checkCheckoutRoots = (
  sql: SqlClient.SqlClient,
  checkoutId: string,
  coordinatorId?: string,
) =>
  Effect.gen(function* () {
    const rows = yield* sql<{
      project_id: string;
      workspace_root: string;
    }>`SELECT project_id,workspace_root
      FROM projection_projects WHERE deleted_at IS NULL`;
    const checkout = rows.find((row) => row.project_id === checkoutId);
    if (!checkout)
      return yield* new AgentMachinesError({ detail: "The checkout registration is unavailable." });
    const root = yield* resolve(checkout.workspace_root);
    for (const row of rows) {
      if (
        row.project_id === checkoutId ||
        (coordinatorId && coordinatorId !== checkoutId && row.project_id !== coordinatorId)
      )
        continue;
      if (workspaceRootsOverlap(root, yield* resolve(row.workspace_root)))
        return yield* new AgentMachinesError({ detail: overlapReason });
    }
  });

export const checkoutOptions = (
  projects: readonly OrchestrationProjectShell[],
  coordinatorId?: string,
) =>
  Effect.gen(function* () {
    const roots = new Map<string, string>();
    for (const p of projects) roots.set(p.id, yield* resolve(p.workspaceRoot));
    const options: CoordinatorCheckoutOption[] = [];
    for (const p of projects) {
      if (
        !p.repositoryIdentity ||
        !moveRepositoryKey(p.repositoryIdentity) ||
        p.assistant?.archivedAt ||
        p.assistant?.scope === "global"
      )
        continue;
      const root = roots.get(p.id)!;
      const overlap = [...roots].some(
        ([id, other]) =>
          id !== p.id &&
          (!coordinatorId || coordinatorId === p.id || id === coordinatorId) &&
          workspaceRootsOverlap(root, other),
      );
      options.push({
        projectId: p.id,
        title: p.title,
        workspaceRoot: p.workspaceRoot,
        repository: moveRepositoryKey(p.repositoryIdentity),
        ...(overlap ? { blockedReason: overlapReason } : {}),
      });
    }
    return options;
  });
