import {
  awaitManagedRelaySessionReady,
  beginManagedRelaySessionBootstrap,
  managedRelayAccountChanges,
  managedRelaySessionAtom,
  managedRelaySessionBootstrapAtom,
} from "@t3tools/client-runtime/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterEach, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { activateCloudRelayAccount, deactivateCloudRelayAccount } from "./CloudAuthProvider";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });

  it.effect(
    "holds relay session waiters during cold-start bootstrap until activation without spurious account changes",
    () =>
      Effect.gen(function* () {
        beginManagedRelaySessionBootstrap(appAtomRegistry);
        expect(appAtomRegistry.get(managedRelaySessionBootstrapAtom)).toBe("pending");

        const accountChanges = yield* managedRelayAccountChanges(appAtomRegistry).pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.promise(() =>
          vi.waitFor(() => {
            expect(
              appAtomRegistry.getNodes().get(managedRelaySessionAtom)?.listeners.size,
            ).toBeGreaterThan(0);
          }),
        );
        const pendingSession = yield* awaitManagedRelaySessionReady(appAtomRegistry, {
          timeoutMs: 5_000,
        }).pipe(Effect.forkChild);

        yield* Effect.yieldNow;
        activateCloudRelayAccount("account-1", async () => "account-1-token");
        const hydrated = yield* Fiber.join(pendingSession);

        // Initial hydration must not trigger a spurious account change, while a
        // subsequent sign-out still emits null.
        deactivateCloudRelayAccount();
        const changes = Array.from(yield* Fiber.join(accountChanges));

        expect(hydrated?.accountId ?? null).toBe("account-1");
        expect(changes).toEqual([null]);
        expect(appAtomRegistry.get(managedRelaySessionBootstrapAtom)).toBe("ready");
      }),
  );

  it.effect(
    "unblocks relay session waiters immediately when cold-start bootstrap resolves signed out",
    () =>
      Effect.gen(function* () {
        beginManagedRelaySessionBootstrap(appAtomRegistry);
        expect(appAtomRegistry.get(managedRelaySessionBootstrapAtom)).toBe("pending");

        const pendingSession = yield* awaitManagedRelaySessionReady(appAtomRegistry, {
          timeoutMs: 5_000,
        }).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        deactivateCloudRelayAccount();
        const hydrated = yield* Fiber.join(pendingSession);

        expect(hydrated).toBeNull();
        expect(appAtomRegistry.get(managedRelaySessionBootstrapAtom)).toBe("ready");
      }),
  );
});
