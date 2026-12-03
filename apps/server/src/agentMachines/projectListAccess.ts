import { AuthAccessWriteScope, AuthTerminalOperateScope } from "@t3tools/contracts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/** Directly issued CLI bearers never acquire paired-client provenance by choosing a subject. */
export function canUseProjectListUi(
  session: Pick<AuthenticatedSession, "scopes" | "method">,
  pairedUi: boolean,
  action: "projectListPreference" | "projectListRead",
) {
  return (
    (pairedUi || session.method === "browser-session-cookie") &&
    session.scopes.includes(AuthTerminalOperateScope) &&
    (action === "projectListRead" || session.scopes.includes(AuthAccessWriteScope))
  );
}
