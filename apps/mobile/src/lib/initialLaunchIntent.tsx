import { createContext, useContext } from "react";
import { extractAgentNotificationDeepLink } from "../features/agent-awareness/notificationPayload";
import { notificationRequestData } from "../features/push/notificationRequestData";
import { controlPlanePushData, routeForPushResponse } from "../features/push/notificationRouting";
import { shouldHandleAppLink } from "./appLinking";

export type LaunchIntent = "pending" | "target" | "default" | "none";
export const InitialLaunchIntent = createContext<LaunchIntent>("pending");
export const useInitialLaunchIntent = () => useContext(InitialLaunchIntent);

export interface InitialLaunch {
  readonly url: string | null;
  readonly intent: "target" | "default";
}

export function resolveInitialLaunch(
  url: string | null,
  response: {
    readonly notification: { readonly request: unknown };
    readonly actionIdentifier: string;
  } | null,
  assistant: { readonly environmentId: string; readonly threadId: string } | null,
): InitialLaunch {
  if (url && shouldHandleAppLink(url)) return { url, intent: "target" };
  const push = controlPlanePushData(notificationRequestData(response?.notification.request));
  if (
    extractAgentNotificationDeepLink(response) ||
    (response && push && routeForPushResponse(push, response.actionIdentifier).kind !== "none")
  ) {
    // Leave notification actions (including a Status reply tag) to the push handlers.
    return { url: null, intent: "target" };
  }
  return {
    url: assistant
      ? `t3code://threads/${encodeURIComponent(assistant.environmentId)}/${encodeURIComponent(assistant.threadId)}`
      : null,
    intent: "default",
  };
}
