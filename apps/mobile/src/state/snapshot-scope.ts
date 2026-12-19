import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { createEnvironmentShellAtoms } from "@t3tools/client-runtime/state/shell";
import { createEnvironmentThreadStateAtoms } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";

function createSnapshots(accountId: string | null) {
  return {
    accountId,
    shell: createEnvironmentShellAtoms(connectionAtomRuntime),
    threads: createEnvironmentThreadStateAtoms(connectionAtomRuntime),
  };
}

// A thread resume can outlive its last subscriber. Bind it to the actual
// registration, so pairing the same environment again cannot revive it.
// Registry removal clears SQLite before a replacement can register.
const snapshots = new WeakMap<object, ReturnType<typeof createSnapshots>>();
export const snapshotScope = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry?.enabled) return null;
    const relay = entry.target._tag === "RelayConnectionTarget";
    const accountId = relay ? (get(managedRelaySessionAtom)?.accountId ?? null) : null;
    if (relay && !accountId) {
      snapshots.delete(entry.target);
      return null;
    }
    const existing = snapshots.get(entry.target);
    if (existing?.accountId === accountId) return existing;
    const scope = createSnapshots(accountId);
    snapshots.set(entry.target, scope);
    return scope;
  }),
);
