import { BearerConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { snapshotScope } from "./snapshot-scope";

const catalog = Atom.make<EnvironmentCatalogState>({ isReady: true, entries: new Map() });
vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return catalog;
    },
  },
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));

const environmentId = EnvironmentId.make("server");
const paired = () =>
  new BearerConnectionTarget({ environmentId, label: "Server", connectionId: "pairing" });
function registration(target: BearerConnectionTarget | RelayConnectionTarget, enabled = true) {
  return {
    isReady: true,
    entries: new Map([[environmentId, { target, enabled, profile: Option.none() }]]),
  };
}

describe("mobile snapshot lifetime", () => {
  it("drops a removed pairing and never reuses its resume on re-pair", () => {
    const registry = AtomRegistry.make();
    const scope = snapshotScope(environmentId);
    const first = paired();
    registry.set(catalog, registration(first));
    const previous = registry.get(scope);
    expect(previous).not.toBeNull();
    registry.set(catalog, registration(first));
    expect(registry.get(scope)).toBe(previous);
    registry.set(catalog, { isReady: true, entries: new Map() });
    expect(registry.get(scope)).toBeNull();
    registry.set(catalog, registration(paired()));
    expect(registry.get(scope)?.threads).not.toBe(previous?.threads);
    registry.set(catalog, registration(first, false));
    expect(registry.get(scope)).toBeNull();
    registry.dispose();
  });
  it("withholds relay snapshots until sign-in and detaches on logout or switch", () => {
    const registry = AtomRegistry.make();
    const scope = snapshotScope(environmentId);
    registry.set(
      catalog,
      registration(new RelayConnectionTarget({ environmentId, label: "Cloud" })),
    );
    expect(registry.get(scope)).toBeNull();
    const login = (accountId: string) =>
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => null });
    login("one");
    const previous = registry.get(scope);
    expect(previous?.accountId).toBe("one");
    login("two");
    expect(registry.get(scope)?.shell).not.toBe(previous?.shell);
    expect(registry.get(scope)?.accountId).toBe("two");
    setManagedRelaySession(registry, null);
    expect(registry.get(scope)).toBeNull();
    registry.dispose();
  });
});
