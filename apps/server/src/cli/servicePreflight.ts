import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/unstable/cli";

import { runServicePreflight } from "../cloud/servicePreflight.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherCapability: Flag.String("launcher-capability").pipe(Flag.withDefault("")),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol, launcherCapability }) =>
    Console.log(
      JSON.stringify(runServicePreflight({ databasePath, launcherProtocol, launcherCapability })),
    ).pipe(Effect.asVoid),
  ),
);
