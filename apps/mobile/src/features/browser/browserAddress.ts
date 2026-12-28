import {
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@cp/client-runtime/state/deviceHubAccess";
import { createRuntimeCommand, squashAtomCommandFailure } from "@cp/client-runtime/state/runtime";
import type { EnvironmentId } from "@cp/contracts";
import { BROWSER_STREAM_PATH } from "@cp/shared/browserStream";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentSession } from "../../state/session";
import type { AddressProblem } from "./page/hostMessages";

const WAIT_STEP_MS = 250;
const WAIT_STEPS = 40;

/**
 * The address for one connection of the live page. It carries a ticket that works
 * for a few minutes: hand it to the page and nowhere else.
 */
export const browserAddressCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "browser:address",
  execute: (environmentId: EnvironmentId, registry) =>
    Effect.gen(function* () {
      const connection = environmentSession.preparedConnectionValueAtom(environmentId);
      // While the app itself reconnects there is no connection to ask with.
      for (let step = 0; step < WAIT_STEPS; step += 1) {
        const prepared = Option.getOrNull(registry.get(connection));
        if (prepared !== null) {
          const access = yield* resolveDeviceHubAccess({
            prepared,
            hubBasePath: BROWSER_STREAM_PATH,
          });
          return withDeviceHubQuery(access.wsBase, access);
        }
        yield* Effect.sleep(WAIT_STEP_MS);
      }
      return null;
    }),
});

export type BrowserAddressAnswer =
  | { readonly address: string }
  | { readonly reason: AddressProblem };

/** Only "unreachable" can get better by trying again. */
const reasonFor = (error: unknown): AddressProblem => {
  if (typeof error !== "object" || error === null) return "unreachable";
  const tag = "_tag" in error ? error._tag : null;
  const status = "status" in error ? error.status : null;
  if (tag === "EnvironmentAuthInvalidError" || status === 401) return "sign-in";
  return tag === "EnvironmentScopeRequiredError" ||
    tag === "EnvironmentOperationForbiddenError" ||
    status === 403
    ? "not-allowed"
    : "unreachable";
};

/** What to tell the page. Says why it failed, never with what. */
export function browserAddressAnswer(
  result: Awaited<ReturnType<typeof browserAddressCommand.run>>,
): BrowserAddressAnswer {
  if (result._tag === "Success") {
    return result.value === null ? { reason: "unreachable" } : { address: result.value };
  }
  return { reason: reasonFor(squashAtomCommandFailure(result)) };
}
