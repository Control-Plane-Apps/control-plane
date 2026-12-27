/**
 * Whether this server has one browser for each thread, shown by its own desktop app, and who may
 * use it.
 *
 * On a server that the desktop app runs, that app owns the browser. This is a rule read from the
 * server's own session record, not a saved choice, so reconnects and restarts cannot change it and
 * no client can claim it. Every other server has no owner and keeps picking any connected app.
 */
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@cp/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { DESKTOP_BOOTSTRAP_SUBJECT } from "../auth/PairingGrantStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

type Session = Pick<EnvironmentAuth.AuthenticatedSession, "subject" | "scopes">;

/** Typing and clicking in a signed-in browser is as powerful as a terminal. */
const WATCH_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
];

export class SharedBrowser extends Context.Service<
  SharedBrowser,
  {
    /** False on servers without a desktop app of their own. */
    readonly enabled: boolean;
    /** The machine's name as shown to people and agents. */
    readonly machine: string;
    /** Only the machine's own app may host pages and publish pictures. */
    readonly isOwner: (session: Session) => boolean;
    /** Watching and controlling need the same access. Linked-machine tokens do not have it. */
    readonly mayWatch: (session: Session) => boolean;
  }
>()("t3/preview/SharedBrowser") {}

export const make = (input: {
  readonly enabled: boolean;
  readonly machine: string;
}): SharedBrowser["Service"] => ({
  ...input,
  isOwner: (session) => input.enabled && session.subject === DESKTOP_BOOTSTRAP_SUBJECT,
  mayWatch: (session) =>
    input.enabled && WATCH_SCOPES.every((scope) => session.scopes.includes(scope)),
});

export const layer = Layer.effect(
  SharedBrowser,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    // One answer for both: what clients are told and what the server enforces.
    const { label, capabilities } = yield* environment.getDescriptor;
    return SharedBrowser.of(make({ enabled: capabilities.sharedBrowser === true, machine: label }));
  }),
);

export const layerTest = (input: Partial<Parameters<typeof make>[0]> = {}) =>
  Layer.succeed(SharedBrowser, make({ enabled: false, machine: "Sample desktop", ...input }));
