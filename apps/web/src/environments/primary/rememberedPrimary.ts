import { EnvironmentId } from "@cp/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const STORAGE_KEY = "control-plane:remembered-primary:v1";

/**
 * The server this app last signed in to. It only says whose saved content may
 * show while the sign-in is checked again. It is not proof of a sign-in, so it
 * must never hold a credential.
 */
const RememberedPrimary = Schema.Struct({
  /** See `primaryServerKey`. */
  server: Schema.String,
  environmentId: EnvironmentId,
  label: Schema.String,
  /** See `signInMark`. */
  signIn: Schema.NullOr(Schema.String),
});
export type RememberedPrimary = typeof RememberedPrimary.Type;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(RememberedPrimary));

export type RememberedPrimaryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// Storage can be blocked or full. Then startup waits for the server, as before.
function attempt<T>(run: () => T): T | null {
  try {
    return run();
  } catch {
    return null;
  }
}

export function readRememberedPrimary(storage: RememberedPrimaryStorage): RememberedPrimary | null {
  return Option.getOrNull(decode(attempt(() => storage.getItem(STORAGE_KEY))));
}

export function rememberPrimary(
  storage: RememberedPrimaryStorage,
  { server, environmentId, label, signIn }: RememberedPrimary,
): void {
  attempt(() =>
    storage.setItem(STORAGE_KEY, JSON.stringify({ server, environmentId, label, signIn })),
  );
}

export function forgetPrimary(storage: RememberedPrimaryStorage): void {
  attempt(() => storage.removeItem(STORAGE_KEY));
}
