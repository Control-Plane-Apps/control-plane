import { describe, expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { runtimeConfig } from "./runtimeConfig.ts";
import { runtimeChildPatch } from "./runtimeEnv.ts";

describe("Control Plane runtime overrides", () => {
  it.effect("chooses a name before validation and defaults only on absence", () =>
    Effect.gen(function* () {
      const port = runtimeConfig("PORT", Config.Port).pipe(Config.withDefault(1234));
      const read = (env: Record<string, string>) => port.parse(ConfigProvider.fromEnv({ env }));
      expect(yield* read({})).toBe(1234);
      expect(yield* read({ T3CODE_PORT: "4200" })).toBe(4200);
      expect(yield* read({ CP_PORT: "4300", T3CODE_PORT: "invalid" })).toBe(4300);
      expect(yield* Effect.isFailure(read({ CP_PORT: "invalid", T3CODE_PORT: "4200" }))).toBe(true);
    }),
  );
  it("pairs only supported options for mixed-version children", () => {
    expect(
      runtimeChildPatch({
        CP_HOST: "",
        T3CODE_HOST: "old",
        T3CODE_NO_BROWSER: "0",
        CP_UNKNOWN: "value",
        T3CODE_DEV_AUTH_TOKEN: "fixture",
        T3CODE_HOME: "fixture",
      }),
    ).toEqual({ CP_HOST: "", T3CODE_HOST: "", CP_NO_BROWSER: "0", T3CODE_NO_BROWSER: "0" });
  });
});
