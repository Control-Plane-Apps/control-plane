import * as Schema from "effect/Schema";
import { Atom } from "effect/unstable/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { PrimaryEnvironmentRequestError, resolveInitialServerAuthGateState } from "./auth";
import { resolveInitialPrimaryEnvironmentDescriptor } from "./context";
import { signInMark } from "./signInMark";
import { createStartupCheck, type StartupState } from "./startupCheck";
import { readPrimaryEnvironmentTarget, type PrimaryEnvironmentTarget } from "./target";

const isRequestError = Schema.is(PrimaryEnvironmentRequestError);

export const primaryStartupAtom = Atom.make<StartupState>({
  phase: "off",
  environmentId: null,
}).pipe(Atom.keepAlive, Atom.withLabel("web-primary-startup"));

export const primaryStartup = createStartupCheck({
  storage: () => window.localStorage,
  signIn: signInMark.page,
  checkSignIn: resolveInitialServerAuthGateState,
  checkIdentity: resolveInitialPrimaryEnvironmentDescriptor,
  isRefusal: (error) => isRequestError(error) && (error.status === 401 || error.status === 403),
  publish: (state) => appAtomRegistry.set(primaryStartupAtom, state),
});

/** The desktop app picks its own server's port at each launch, so the address is no key there. */
export function primaryServerKey(target: PrimaryEnvironmentTarget): string {
  return target.source === "desktop-managed" ? "desktop" : target.target.httpBaseUrl;
}

/**
 * Whether this load can start from saved content. A desktop interface update
 * on trial waits for the server, because its health check expects that order.
 */
export function beginFromSavedContent(url: URL): boolean {
  if (url.searchParams.has("__uiTicket")) return false;
  let target: PrimaryEnvironmentTarget | null;
  try {
    target = readPrimaryEnvironmentTarget();
  } catch {
    return false;
  }
  return target !== null && primaryStartup.begin(primaryServerKey(target));
}
