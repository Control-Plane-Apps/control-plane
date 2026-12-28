import type { EnvironmentId } from "@cp/contracts";

import {
  forgetPrimary,
  readRememberedPrimary,
  rememberPrimary,
  type RememberedPrimary,
  type RememberedPrimaryStorage,
} from "./rememberedPrimary";
import { isPendingMark } from "./signInMark";

/**
 * - `off`: nothing remembered, so startup waits for the server.
 * - `checking`: saved content may show, but nothing may be sent or look live.
 * - `passed`: the server confirmed the sign-in and its identity.
 * - `refused`: the server said this browser is not signed in.
 * - `changed`: another server answers at this address.
 * - `ended`: the server ended this sign-in while the app was open.
 */
export type StartupPhase = "off" | "checking" | "passed" | "refused" | "changed" | "ended";

export interface StartupState {
  readonly phase: StartupPhase;
  /** Whose saved content is showing, or null when `phase` is `off`. */
  readonly environmentId: EnvironmentId | null;
}

type SignIn = { readonly status: string };
type Identity = Pick<RememberedPrimary, "environmentId" | "label">;

const RETRY_MS = 2_000;

/**
 * Lets saved content show before the server answers. The sign-in and the
 * server's identity are checked together in the background. Only an answer
 * settles the check: an unreachable or slow server leaves it `checking`.
 */
export function createStartupCheck<G extends SignIn>(deps: {
  readonly storage: () => RememberedPrimaryStorage;
  /** The sign-in this page loaded under. */
  readonly signIn: string;
  readonly checkSignIn: () => Promise<G>;
  readonly checkIdentity: () => Promise<Identity>;
  /** An error that is itself a refusal, such as a 401. */
  readonly isRefusal: (error: unknown) => boolean;
  readonly publish: (state: StartupState) => void;
}) {
  let state: StartupState = { phase: "off", environmentId: null };
  let remembered: RememberedPrimary | null = null;
  let refusal: G | null = null;
  let signedIn = false;
  /** Other saved machines are already in use, so it is too late to hold them back. */
  let othersInUse = false;
  /** A late refusal from before the sign-in was accepted here, see `refusedLate`. */
  let earlyRefusal: (() => boolean) | null = null;
  let identity: (Identity & { readonly server: string }) | null = null;
  let waiting: Array<() => void> = [];

  const move = (phase: StartupPhase) => {
    state = { ...state, phase };
    deps.publish(state);
  };

  const settle = () => {
    if (!signedIn || identity === null) return;
    if (state.phase === "changed" || state.phase === "ended") return;
    rememberPrimary(deps.storage(), { ...identity, signIn: deps.signIn });
    if (state.phase !== "checking" && state.phase !== "refused") return;
    move("passed");
    for (const resume of waiting.splice(0)) resume();
  };

  const refuse = (result: G | null) => {
    signedIn = false;
    forgetPrimary(deps.storage());
    if (state.phase !== "checking") return;
    refusal = result;
    move("refused");
  };

  const answered = async <T>(check: () => Promise<T>): Promise<T> => {
    while (true) {
      try {
        return await check();
      } catch (error) {
        if (deps.isRefusal(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
  };

  const signedInResult = (result: G) => {
    const refusedBefore = earlyRefusal?.() ?? false;
    earlyRefusal = null;
    if (result.status !== "authenticated") return refuse(result);
    signedIn = true;
    refusal = null;
    if (refusedBefore) return signInEnded();
    settle();
  };

  const signInEnded = () => {
    forgetPrimary(deps.storage());
    // The pairing screen also tries to connect. It has nothing to hide, and
    // loading it again would lose a half-typed code.
    if (!signedIn) return;
    signedIn = false;
    move("ended");
  };

  const identified = (server: string, found: Identity) => {
    if (remembered !== null && remembered.environmentId !== found.environmentId) {
      forgetPrimary(deps.storage());
      if (state.phase !== "changed") move("changed");
      return;
    }
    identity = { server, environmentId: found.environmentId, label: found.label };
    settle();
  };

  return {
    /** Starts from what was remembered for `server`. False means wait for the server. */
    begin(server: string): boolean {
      if (state.phase !== "off") return state.phase === "checking";
      // The sign-in already settled the ordinary way in this page.
      if (signedIn || othersInUse || isPendingMark(deps.signIn)) return false;
      const saved = readRememberedPrimary(deps.storage());
      if (saved === null || saved.server !== server || saved.signIn !== deps.signIn) return false;
      remembered = saved;
      state = { phase: "checking", environmentId: saved.environmentId };
      deps.publish(state);
      void answered(deps.checkSignIn).then(signedInResult, () => refuse(null));
      void answered(deps.checkIdentity).then(
        (found) => identified(server, found),
        () => refuse(null),
      );
      return true;
    },
    /** The answer that ended a start from saved content, for the pairing screen. */
    refusal: () => refusal,
    clearRefusal() {
      refusal = null;
    },
    /** Reports a sign-in result that startup or pairing got the ordinary way. */
    signInChecked: signedInResult,
    /** The server ended this sign-in after startup, so nothing of it may show. */
    signInEnded,
    /**
     * A startup request was refused after another one like it was accepted. When
     * that comes before the sign-in counts here, saved content goes at once and
     * the refusal is kept, so an accepted answer cannot undo it while it `stands`.
     */
    refusedLate(stands: () => boolean) {
      if (signedIn) return signInEnded();
      earlyRefusal = stands;
      refuse(null);
    },
    /** Reports the identity a server gave the ordinary way. */
    identified,
    /** The remembered server, while its saved content may show. */
    rememberedFor(server: string): Identity | null {
      return (state.phase === "checking" || state.phase === "passed") &&
        remembered?.server === server
        ? remembered
        : null;
    },
    /** Resolves once requests may go to the server. */
    allowed(): Promise<void> {
      if (state.phase === "off" || state.phase === "passed") return Promise.resolve();
      return new Promise((resolve) => waiting.push(resolve));
    },
    /**
     * Whether the other saved machines must stay unlisted and uncontacted until
     * `allowed`. Asked once, when their list is built: a page that starts using
     * them the ordinary way can no longer start from saved content.
     */
    holdsOtherMachines(): boolean {
      const held = state.phase !== "off" && state.phase !== "passed";
      if (!held) othersInUse = true;
      return held;
    },
    isChecking: () => state.phase === "checking",
  };
}
