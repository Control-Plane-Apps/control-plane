import { type EnvironmentConnectionPhase } from "@cp/client-runtime/connection";
import { EnvironmentId, ThreadId, type ServerConfig } from "@cp/contracts";

export interface EnvironmentRuntimeState {
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
  /** The sign-in expired or was revoked: offer pairing, not a retry. */
  readonly signInEnded?: true;
  readonly serverConfig: ServerConfig | null;
}

export interface ConnectedEnvironmentSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayUrl: string;
  readonly isRelayManaged: boolean;
  /** False when the user switched the environment off in Settings. */
  readonly isEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
  /** The sign-in expired or was revoked: offer pairing, not a retry. */
  readonly signInEnded?: true;
}

export interface SelectedThreadRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}
