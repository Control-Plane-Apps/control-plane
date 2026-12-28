import {
  type AuthClientPresentationMetadata,
  type AuthEnvironmentScope,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@cp/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ConnectionAttemptError } from "../connection/model.ts";

export interface PreparedSshEnvironment {
  readonly bootstrap: DesktopSshEnvironmentBootstrap;
  readonly bearerToken: string;
}

export interface ProvisionedSshEnvironment extends PreparedSshEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Stable for one signed-in session, including same-account token refreshes. */
export interface CloudSessionIdentity {
  readonly accountId: string;
}

export class CloudSession extends Context.Service<
  CloudSession,
  {
    readonly identity: Effect.Effect<Option.Option<CloudSessionIdentity>>;
    readonly clerkToken: Effect.Effect<string, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/platform/capabilities/CloudSession") {}

export class RelayDeviceIdentity extends Context.Service<
  RelayDeviceIdentity,
  {
    readonly deviceId: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/platform/capabilities/RelayDeviceIdentity") {}

export class ClientPresentation extends Context.Service<
  ClientPresentation,
  {
    readonly metadata: AuthClientPresentationMetadata;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  }
>()("@cp/client-runtime/platform/capabilities/ClientPresentation") {}

export class PrimaryEnvironmentAuth extends Context.Service<
  PrimaryEnvironmentAuth,
  {
    readonly bearerToken: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
    /**
     * Whether the primary still accepts this browser's cookie. A browser cannot
     * see why a WebSocket upgrade was refused, so reconnects ask here first.
     * Must answer true whenever the server gives no definite answer.
     */
    readonly hasSession?: Effect.Effect<boolean>;
    /**
     * Fails when another sign-in replaced this one while the connection was
     * being prepared. Runs right before the socket opens and again once the
     * session is ready, right before the app gets it, so it must not wait.
     */
    readonly confirmSignIn?: Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/platform/capabilities/PrimaryEnvironmentAuth") {}

/**
 * Holds back the other saved environments: while `isHeld`, they are neither
 * listed nor contacted. `isHeld` is read once, when the registry is built, and
 * `released` completes when they may be used. Clients that never hold them
 * leave this unset.
 *
 * `hasUnidentified` tells whether the platform also holds back environments
 * of its own whose id it only learns by contacting them. It is read again after
 * each reconcile of the platform's environments.
 */
export interface SavedEnvironmentsHoldShape {
  readonly isHeld: () => boolean;
  readonly released: Effect.Effect<void>;
  readonly hasUnidentified?: () => boolean;
}

export const SavedEnvironmentsHold = Context.Reference<SavedEnvironmentsHoldShape | null>(
  "@cp/client-runtime/platform/capabilities/SavedEnvironmentsHold",
  { defaultValue: () => null },
);

export class SshEnvironmentGateway extends Context.Service<
  SshEnvironmentGateway,
  {
    readonly provision: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<ProvisionedSshEnvironment, ConnectionAttemptError>;
    readonly prepare: (input: {
      readonly connectionId: string;
      readonly expectedEnvironmentId: EnvironmentId;
      readonly target: DesktopSshEnvironmentTarget;
    }) => Effect.Effect<PreparedSshEnvironment, ConnectionAttemptError>;
    readonly disconnect: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@cp/client-runtime/platform/capabilities/SshEnvironmentGateway") {}
