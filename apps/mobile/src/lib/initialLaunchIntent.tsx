import { createContext, useContext } from "react";
import { extractAgentNotificationDeepLink } from "../features/agent-awareness/notificationPayload";
import { notificationRequestData } from "../features/push/notificationRequestData";
import { controlPlanePushData, routeForPushResponse } from "../features/push/notificationRouting";
import { shouldHandleAppLink } from "./appLinking";

export type LaunchIntent = "pending" | "target" | "default" | "none";
export const InitialLaunchIntent = createContext<LaunchIntent>("pending");
export const useInitialLaunchIntent = () => useContext(InitialLaunchIntent);

/** Longest the launch screen waits for local state or the Assistant before showing Home. */
export const LAUNCH_SPLASH_CAP_MS = 2500;

export interface InitialLaunch {
  readonly url: string | null;
  readonly intent: "target" | "default";
}

interface LaunchNotificationResponse {
  readonly notification: { readonly request: unknown };
  readonly actionIdentifier: string;
}

/** An in-app path ("/threads/a/b") as a URL the navigator's linking config accepts. */
function appUrl(path: string): string {
  return `t3code:/${path.startsWith("/") ? path : `/${path}`}`;
}

/** Where a notification tap lands, or null when it has no screen of its own. */
function notificationTargetPath(response: LaunchNotificationResponse | null): string | null {
  if (response === null) return null;
  const push = controlPlanePushData(notificationRequestData(response.notification.request));
  if (push !== null) {
    const route = routeForPushResponse(push, response.actionIdentifier);
    if (route.kind !== "none") return route.path;
  }
  return extractAgentNotificationDeepLink(response);
}

export function resolveInitialLaunch(
  url: string | null,
  response: LaunchNotificationResponse | null,
  assistant: { readonly environmentId: string; readonly threadId: string } | null,
): InitialLaunch {
  if (url && shouldHandleAppLink(url)) return { url, intent: "target" };
  // A notification's screen is the initial route, so neither Home nor the
  // Assistant draws first. Its push handler still runs (the Status reply tag);
  // navigating to the route already on top only refreshes its params.
  const target = notificationTargetPath(response);
  if (target !== null) return { url: appUrl(target), intent: "target" };
  return {
    url: assistant
      ? `t3code://threads/${encodeURIComponent(assistant.environmentId)}/${encodeURIComponent(assistant.threadId)}`
      : null,
    intent: "default",
  };
}

/**
 * The iPhone launch, or null to keep the launch screen up. It waits for the
 * notification lookup, the local cache, and (when nothing is cached) an
 * environment that may still deliver the Assistant. `timedOut` caps every
 * wait, so a slow or offline phone falls back to Home instead of hanging.
 */
export function decideInitialLaunch(input: {
  readonly url: string | null;
  /** `undefined` while expo-notifications is still reading the launch response. */
  readonly response: LaunchNotificationResponse | null | undefined;
  readonly assistant: { readonly environmentId: string; readonly threadId: string } | null;
  readonly localStateLoading: boolean;
  readonly assistantMayArrive: boolean;
  readonly timedOut: boolean;
}): InitialLaunch | null {
  if (input.response === undefined && !input.timedOut) return null;
  const launch = resolveInitialLaunch(input.url, input.response ?? null, input.assistant);
  if (
    launch.intent === "default" &&
    launch.url === null &&
    !input.timedOut &&
    (input.localStateLoading || input.assistantMayArrive)
  ) {
    return null;
  }
  return launch;
}
