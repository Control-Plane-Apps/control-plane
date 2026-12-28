import {
  AVAILABLE_CONNECTION_STATE,
  connectionProjectionPhase,
} from "@cp/client-runtime/connection";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
  createShellEnvironmentAtoms,
  type EnvironmentShellState,
  isPendingEnvironmentShellState,
} from "@cp/client-runtime/state/shell";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
  hasHeldEnvironments,
  isEnvironmentHeld,
} from "@cp/client-runtime/state/connections";
import type { EnvironmentId } from "@cp/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { atRestWhileUnchecked, snapshotAtRest } from "./savedContent";

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(
  Atom.family((environmentId: EnvironmentId) =>
    atRestWhileUnchecked(environmentShell.stateAtom(environmentId), environmentId, (state) => ({
      ...state,
      snapshot: Option.map(state.snapshot, snapshotAtRest),
    })),
  ),
);

export const allEnvironmentShellsBootstrappedAtom = Atom.make((get) => {
  const catalog = AsyncResult.value(get(environmentCatalog.catalogAtom));
  if (Option.isNone(catalog) || hasHeldEnvironments(catalog.value)) {
    return false;
  }
  for (const environmentId of enabledEnvironmentIds(catalog.value)) {
    if (Option.isSome(get(environmentShell.stateValueAtom(environmentId)).snapshot)) {
      continue;
    }
    const connection = Option.getOrElse(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      () => AVAILABLE_CONNECTION_STATE,
    );
    if (connectionProjectionPhase(connection) !== "disconnected") {
      return false;
    }
    // A retrying environment is only transiently disconnected; give it its
    // first retries before letting the landing settle without its snapshot.
    if (connection.phase === "backoff" && connection.desired && connection.attempt <= 2) {
      return false;
    }
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-shells-bootstrapped"));

/**
 * Every enabled environment has finished reading its cached shell. At launch
 * each environment reads its cache on its own, so lists that render as soon as
 * the first lands show one environment's Projects and then reflow when the
 * next one arrives.
 */
export const allEnvironmentShellCachesReadAtom = Atom.make((get) => {
  const catalog = AsyncResult.value(get(environmentCatalog.catalogAtom));
  if (Option.isNone(catalog)) {
    return false;
  }
  for (const environmentId of enabledEnvironmentIds(catalog.value)) {
    if (isPendingEnvironmentShellState(get(environmentShell.stateValueAtom(environmentId)))) {
      return false;
    }
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-shell-caches-read"));

function expectsPrimaryEnvironment(): boolean {
  return !isHostedStaticApp() && (typeof window === "undefined" || !isLocalEnvironmentDisabled());
}

export function isEnvironmentRemoved(
  catalog: EnvironmentCatalogState,
  environmentId: EnvironmentId,
  requiresPrimaryEnvironment = expectsPrimaryEnvironment(),
): boolean {
  if (!catalog.isReady || catalog.entries.has(environmentId)) return false;
  if (isEnvironmentHeld(catalog, environmentId)) return false;
  return catalogDiscoveryComplete(catalog, requiresPrimaryEnvironment);
}

function catalogDiscoveryComplete(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
) {
  // Persisted connections can arrive before the platform registers its primary.
  return (
    !requiresPrimaryEnvironment ||
    Array.from(catalog.entries.values()).some(
      (entry) => entry.target._tag === "PrimaryConnectionTarget",
    )
  );
}

/** Cached or missing snapshots cannot establish that a saved project no longer exists. */
export function createAllEnvironmentProjectSnapshotsReadyAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly requiresPrimaryEnvironment: boolean;
}) {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    // The persisted catalog can emit before platform discovery registers the
    // primary environment. Neither that gap nor an empty catalog proves absence.
    if (!catalog.isReady || catalog.entries.size === 0) return false;
    if (hasHeldEnvironments(catalog)) return false;
    if (!catalogDiscoveryComplete(catalog, input.requiresPrimaryEnvironment)) return false;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      const shell = get(input.shellStateValueAtom(environmentId));
      if (shell.status !== "live" || Option.isNone(shell.snapshot)) return false;
    }
    return true;
  }).pipe(Atom.withLabel("web-all-environment-project-snapshots-ready"));
}

export const allEnvironmentProjectSnapshotsReadyAtom =
  createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    shellStateValueAtom: environmentShell.stateValueAtom,
    requiresPrimaryEnvironment: expectsPrimaryEnvironment(),
  });
