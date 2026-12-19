import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

vi.mock("../lib/uuid", () => ({
  uuidv4: vi.fn(() => "generated-device-id"),
}));

import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

describe("MobileStorage agent-awareness device id caching", () => {
  it.effect("caches an existing device id in memory across repeated reads", () =>
    Effect.gen(function* () {
      let getItemCalls = 0;
      let setItemCalls = 0;
      const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: () =>
          Effect.sync(() => {
            getItemCalls += 1;
            return "stored-device-id";
          }),
        setItem: () =>
          Effect.sync(() => {
            setItemCalls += 1;
          }),
        removeItem: () => Effect.void,
      });

      const storage = yield* MobileStorage.make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, secureStorage),
      );

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("stored-device-id");
      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("stored-device-id");
      expect(yield* storage.loadAgentAwarenessDeviceId).toBe("stored-device-id");
      expect(getItemCalls).toBe(1);
      expect(setItemCalls).toBe(0);
    }),
  );

  it.effect("deduplicates concurrent cold-start lookups and persists one generated id", () =>
    Effect.gen(function* () {
      const releaseGetItem = yield* Deferred.make<void>();
      let getItemCalls = 0;
      const written: Array<readonly [string, string]> = [];
      const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: () =>
          Effect.gen(function* () {
            getItemCalls += 1;
            yield* Deferred.await(releaseGetItem);
            return null;
          }),
        setItem: (key, value) =>
          Effect.sync(() => {
            written.push([key, value]);
          }),
        removeItem: () => Effect.void,
      });

      const storage = yield* MobileStorage.make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, secureStorage),
      );

      const first = yield* Effect.forkChild(storage.loadOrCreateAgentAwarenessDeviceId);
      const second = yield* Effect.forkChild(storage.loadOrCreateAgentAwarenessDeviceId);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseGetItem, undefined);

      expect(yield* Fiber.join(first)).toBe("generated-device-id");
      expect(yield* Fiber.join(second)).toBe("generated-device-id");
      expect(getItemCalls).toBe(1);
      expect(written).toEqual([["t3code.agent-awareness.device-id", "generated-device-id"]]);
    }),
  );

  it.effect("does not cache transient secure-storage failures", () =>
    Effect.gen(function* () {
      let getItemCalls = 0;
      const secureStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: (key) =>
          Effect.suspend(() => {
            getItemCalls += 1;
            if (getItemCalls === 1) {
              return Effect.fail(
                new MobileSecureStorage.MobileSecureStorageError({
                  operation: "read",
                  key,
                  cause: new Error("Keychain locked"),
                }),
              );
            }
            return Effect.succeed("recovered-device-id");
          }),
        setItem: () => Effect.void,
        removeItem: () => Effect.void,
      });

      const storage = yield* MobileStorage.make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, secureStorage),
      );

      const failed = yield* Effect.result(storage.loadOrCreateAgentAwarenessDeviceId);
      expect(failed._tag).toBe("Failure");

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("recovered-device-id");
      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("recovered-device-id");
      expect(getItemCalls).toBe(2);
    }),
  );
});
