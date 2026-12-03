import { EnvironmentId } from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const decodeOwner = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      claudePlanOwnerEnvironmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
    }),
  ),
);

/** Descriptor and provider layers can read the persisted owner independently of settings hydration. */
export const readClaudePlanOwner = (fs: FileSystem.FileSystem, settingsPath: string) =>
  fs.readFileString(settingsPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
    Effect.flatMap(decodeOwner),
    Effect.map((settings) => settings.claudePlanOwnerEnvironmentId),
  );
