import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerConfig } from "@cp/contracts";
import { Atom } from "effect/unstable/reactivity";

import { isPreviewSupportedInRuntime } from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";

/**
 * Where a thread's browser is.
 * - local: this app loads the page itself, as it always has.
 * - shared: the page runs on the thread's machine and this app shows it.
 * - update: that machine is too old for sharing, so this app loads its own copy.
 * - unknown: that server has not introduced itself yet, so nothing is loaded.
 */
export type SharedBrowserMode = "local" | "shared" | "update" | "unknown";

export function resolveSharedBrowserMode(input: {
  /** True for the server this app started itself. */
  readonly isThisMachine: boolean;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null | undefined;
}): SharedBrowserMode {
  if (input.isThisMachine) return "local";
  if (!input.serverConfig) return "unknown";
  const { capabilities } = input.serverConfig.environment;
  if (capabilities.sharedBrowser === true) return "shared";
  // Only a desktop app can host a browser. Other servers keep today's rule.
  return capabilities.serverSelfUpdate === "desktop-managed" ? "update" : "local";
}

export interface SharedBrowserEnvironment {
  readonly mode: SharedBrowserMode;
  readonly machine: string;
}

export type SharedBrowserEnvironments = ReadonlyMap<EnvironmentId, SharedBrowserEnvironment>;

const LOCAL: SharedBrowserEnvironment = { mode: "local", machine: "" };

const sameEnvironments = (left: SharedBrowserEnvironments, right: SharedBrowserEnvironments) =>
  left.size === right.size &&
  [...left].every(([environmentId, { mode, machine }]) => {
    const other = right.get(environmentId);
    return other?.mode === mode && other.machine === machine;
  });

/**
 * Every environment whose browser is not simply local. Keeps its identity while
 * nothing changed, and keeps the last known answer while a server is away, so a
 * dropped connection never moves a browser to this machine.
 */
const sharedBrowserEnvironmentsAtom = (() => {
  let previous: SharedBrowserEnvironments = new Map();
  return Atom.make((get): SharedBrowserEnvironments => {
    const next = new Map<EnvironmentId, SharedBrowserEnvironment>();
    if (!isPreviewSupportedInRuntime()) return next;
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const { entry, serverConfig } = presentation;
      const mode = resolveSharedBrowserMode({
        isThisMachine: entry.target._tag === "PrimaryConnectionTarget",
        serverConfig,
      });
      const known = mode === "unknown" ? previous.get(environmentId) : undefined;
      next.set(environmentId, known ?? { mode, machine: entry.target.label });
    }
    if (!sameEnvironments(previous, next)) previous = next;
    return previous;
  }).pipe(Atom.keepAlive, Atom.withLabel("web-shared-browser-environments"));
})();

export function useSharedBrowserEnvironments(): SharedBrowserEnvironments {
  return useAtomValue(sharedBrowserEnvironmentsAtom);
}

export function useSharedBrowserEnvironment(
  environmentId: EnvironmentId | null | undefined,
): SharedBrowserEnvironment {
  const environments = useSharedBrowserEnvironments();
  return (environmentId && environments.get(environmentId)) || LOCAL;
}

/** For code outside React. */
export const readSharedBrowserEnvironment = (
  environmentId: EnvironmentId,
): SharedBrowserEnvironment =>
  appAtomRegistry.get(sharedBrowserEnvironmentsAtom).get(environmentId) ?? LOCAL;

/** False for a thread whose page runs on another machine. */
export const mayHostHere = (
  environments: SharedBrowserEnvironments,
  environmentId: EnvironmentId,
): boolean => {
  const mode = environments.get(environmentId)?.mode ?? "local";
  return mode === "local" || mode === "update";
};
