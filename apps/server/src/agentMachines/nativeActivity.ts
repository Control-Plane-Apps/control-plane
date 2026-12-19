import type { OrchestrationShellSnapshot } from "@t3tools/contracts";

import type { HomeProject } from "./AgentMachines.ts";
import { matchPeerProject } from "./projectMatch.ts";

interface NativeAgent {
  readonly projectId: string;
  readonly peerProjectId: string;
  readonly projectName: string;
  readonly threadId: string;
  readonly title: string;
  readonly role: "manager" | "worker";
}

/** Only native threads execute here. Project remoteAgents are placements on other hosts. */
export function buildNativeActivity(
  homeProjects: readonly HomeProject[],
  peerSnapshot: OrchestrationShellSnapshot,
) {
  return buildNativeReport(homeProjects, peerSnapshot)?.activity;
}

export function buildNativeReport(
  homeProjects: readonly HomeProject[],
  peerSnapshot: OrchestrationShellSnapshot,
) {
  const homes = new Map<string, HomeProject | null>();
  for (const home of homeProjects) {
    const match = matchPeerProject(home, peerSnapshot.projects, true);
    if (match.kind !== "matched") continue;
    // Two local Projects can resolve to the same peer. Neither owns it unambiguously.
    homes.set(match.projectId, homes.has(match.projectId) ? null : home);
  }

  const visible = new Map<string, HomeProject>();
  for (const project of peerSnapshot.projects) {
    const home = homes.get(project.id);
    if (home && project.assistant?.retiredAt == null) visible.set(project.id, home);
  }
  if (visible.size === 0) return undefined;

  const agents: NativeAgent[] = [];
  for (const thread of nativeRunningThreads(peerSnapshot)) {
    const home = visible.get(thread.projectId);
    if (!home) continue;
    agents.push({
      projectId: home.id,
      projectName: home.title,
      peerProjectId: thread.projectId,
      threadId: thread.id,
      title: thread.title,
      role: thread.pinnedAt != null ? "manager" : "worker",
    });
  }
  return {
    activity: { reportedAt: peerSnapshot.updatedAt, agents },
    projects: Array.from(visible, ([peerProjectId, home]) => ({
      projectId: home.id,
      peerProjectId,
    })),
  };
}

export function* nativeRunningThreads(peerSnapshot: OrchestrationShellSnapshot) {
  const visible = new Set<string>();
  const excluded = new Set<string>();
  for (const project of peerSnapshot.projects) {
    if (project.assistant?.retiredAt != null) continue;
    visible.add(project.id);
    if (project.assistant) excluded.add(project.assistant.coordinatorThreadId);
    for (const mirror of project.remoteAgents ?? []) excluded.add(mirror.threadId);
  }
  for (const thread of peerSnapshot.threads) {
    if (
      !visible.has(thread.projectId) ||
      excluded.has(thread.id) ||
      thread.archivedAt != null ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.latestTurn?.state !== "running" ||
      thread.latestTurn.completedAt != null ||
      (thread.session != null &&
        thread.session.status !== "running" &&
        thread.session.status !== "starting") ||
      (thread.session?.activeTurnId != null &&
        thread.session.activeTurnId !== thread.latestTurn.turnId)
    ) {
      continue;
    }
    excluded.add(thread.id);
    yield thread;
  }
}
