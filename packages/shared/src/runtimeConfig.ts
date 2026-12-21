import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";

import type { RuntimeOption } from "./runtimeEnv.ts";

// Resolve the raw value first. A malformed CP value must fail validation,
// even when the old setting happens to be valid.
export function runtimeConfig<A>(key: RuntimeOption, parse: (name: string) => Config.Config<A>) {
  const name = `CP_${key}`;
  return Config.String(name).pipe(
    Config.orElse(() => Config.String(`T3CODE_${key}`)),
    Config.mapEffect((value) =>
      parse(name).parse(ConfigProvider.fromEnv({ env: { [name]: value } })),
    ),
  );
}
