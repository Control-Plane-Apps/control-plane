import { createRouter, RouterHistory } from "@tanstack/react-router";

import { trackSettingsHistory } from "./components/settings/settingsExit";
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  trackSettingsHistory(history);
  return createRouter({
    routeTree,
    history,
    context: {},
    // Route components are split chunks (autoCodeSplitting in vite.config);
    // fetching them on hover/focus intent hides the load from the first
    // settings or pull-request navigation.
    defaultPreload: "intent",
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
