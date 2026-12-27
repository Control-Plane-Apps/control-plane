import type { ServerConfig } from "@cp/contracts";

/**
 * "ready": the machine shares its threads' browsers.
 * "update": its Control Plane is a desktop app from before that.
 * "none": there is no desktop app that could show a page, or nothing is known yet.
 */
export type BrowserSupport = "ready" | "update" | "none";

export function browserSupport(config: ServerConfig | null | undefined): BrowserSupport {
  const capabilities = config?.environment.capabilities;
  if (capabilities?.sharedBrowser === true) return "ready";
  return capabilities?.serverSelfUpdate === "desktop-managed" ? "update" : "none";
}
