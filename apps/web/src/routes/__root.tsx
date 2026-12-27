import { desktopUiReceipts } from "../desktopUiRefresh";
import { watchDesktopUi } from "../desktopUiOffer";
import { type ServerLifecycleWelcomePayload } from "@cp/contracts";
import { scopedProjectKey, scopeProjectRef } from "@cp/client-runtime/environment";
import { squashAtomCommandFailure } from "@cp/client-runtime/state/runtime";
import {
  Outlet,
  Link,
  redirect,
  createRootRoute,
  type ErrorComponentProps,
  useLocation,
  useRouter,
} from "@tanstack/react-router";
import { CheckIcon, CopyIcon } from "~/icons";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APP_BASE_NAME, APP_DISPLAY_NAME, APP_STAGE_LABEL, APP_VERSION } from "../branding";
import { resolveServerBackedAppDisplayName } from "../branding.logic";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette } from "../components/CommandPalette";
import { CustomSnoozeDialogHost } from "../components/CustomSnoozeDialog";
import { ConfirmDialogHost } from "../components/ConfirmDialogHost";
import { AssistantDialogsHost } from "../components/assistants/AssistantDialogsHost";
import { FirstRunGate } from "../components/onboarding/FirstRunGate";
import { ConnectOnboardingDialog } from "../components/cloud/ConnectOnboardingDialog";
import { RelayClientInstallDialog } from "../components/cloud/RelayClientInstallDialog";
import { SshPasswordPromptDialog } from "../components/desktop/SshPasswordPromptDialog";
import { SnapShotCoordinator } from "../components/desktop/SnapShotCoordinator";
import { DesktopAppActivationCoordinator } from "../components/desktop/DesktopAppActivationCoordinator";
import { ProviderUpdateLaunchNotification } from "../components/ProviderUpdateLaunchNotification";
import { ThreadNotificationCoordinator } from "../components/ThreadNotificationCoordinator";
import { CoordinatorThreadWarmup } from "../components/CoordinatorThreadWarmup";
import { AssistantPingToasts } from "../components/assistant/AssistantPingToasts";
import { ProjectCloneToastCoordinator } from "../components/ProjectCloneToastCoordinator";
import { SlowRpcRequestToastCoordinator } from "../components/SlowRpcRequestToastCoordinator";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import {
  AnchoredToastProvider,
  stackedThreadToast,
  ToastProvider,
  toastManager,
} from "../components/ui/toast";
import { resolveAndPersistPreferredEditor } from "../editorPreferences";
import { applyAppearanceFontVariables } from "~/appearanceFonts";
import { useClientSettings } from "../hooks/useSettings";
import { PlanAgentSelectionHeal } from "../planAgentSelectionHeal";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { useUiStateStore } from "../uiStateStore";
import { syncBrowserChromeTheme } from "../hooks/useTheme";
import { configureClientTracing } from "../observability/clientTracing";
import {
  peekPairingTokenFromUrl,
  PrimaryEnvironmentRequestError,
  resolveInitialServerAuthGateState,
} from "../environments/primary";
import {
  beginFromSavedContent,
  primaryStartup,
  primaryStartupAtom,
} from "../environments/primary/primaryStartup";
import { signInMark } from "../environments/primary/signInMark";
import { recoverWhenServerAnswers } from "../environments/primary/startupRecovery";
import { hasHostedPairingRequest, isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { shellEnvironment } from "../state/shell";
import { useAtomValue } from "@effect/atom-react";
import * as Schema from "effect/Schema";
import { useAtomCommand } from "../state/use-atom-command";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import {
  primaryServerConfigAtom,
  primaryServerConfigEventAtom,
  primaryServerWelcomeAtom,
} from "../state/server";
import { readProject, setActiveEnvironmentId, useActiveEnvironmentId } from "../state/entities";
import {
  createKeybindingsUpdateToastController,
  type KeybindingsUpdateToastController,
} from "../components/KeybindingsUpdateToast.logic";

import { getDesktopSnapShotBridge } from "../lib/desktopSnapShot";
import { installDesktopPasteAsText } from "../lib/desktopPasteAsText";
import { shouldResumeSnapShotSetupOnStartup } from "../lib/snapShotSetupResume";

const WAITS_FOR_SERVER = new Set(["/pair", "/connect", "/welcome"]);

export const Route = createRootRoute({
  beforeLoad: async ({ location }) => {
    if (location.pathname === "/pair" && hasHostedPairingRequest(new URL(window.location.href))) {
      return {
        authGateState: {
          status: "hosted-pairing",
        } as const,
      };
    }

    if (isLocalEnvironmentDisabled() || isHostedStaticApp(new URL(window.location.href))) {
      return {
        authGateState: {
          status: "hosted-static",
        } as const,
      };
    }

    const refusal = primaryStartup.refusal();
    if (refusal) {
      // Pairing asks the server again from here on.
      if (location.pathname === "/pair") primaryStartup.clearRefusal();
      return { authGateState: refusal };
    }
    // Setup and pairing need the server's own answer.
    if (
      !WAITS_FOR_SERVER.has(location.pathname) &&
      peekPairingTokenFromUrl() === null &&
      beginFromSavedContent(new URL(window.location.href))
    ) {
      return { authGateState: { status: "remembered" } as const };
    }

    const authGateState = await desktopUiReceipts.loadAuth(resolveInitialServerAuthGateState);
    if (authGateState.status === "authenticated" && signInMark.hasNewSignIn()) {
      // This page may still hold the earlier sign-in's content and queued messages.
      if (location.pathname === "/pair") window.history.replaceState({}, "", "/");
      window.location.reload();
      return new Promise<never>(() => {});
    }
    primaryStartup.signInChecked(authGateState);
    if (
      authGateState.status === "authenticated" &&
      getDesktopSnapShotBridge() &&
      shouldResumeSnapShotSetupOnStartup() &&
      location.pathname !== "/settings/snap-shot"
    ) {
      throw redirect({ to: "/settings/snap-shot", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  notFoundComponent: RootRouteNotFoundView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteNotFoundView() {
  return (
    <main className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <h1 className="text-lg font-medium text-foreground">Page not found</h1>
        <p className="text-sm text-muted-foreground">
          This link doesn't point to a page in {APP_DISPLAY_NAME}. Go home to choose a workspace or
          start a thread.
        </p>
        <Button render={<Link to="/" replace />}>Go home</Button>
      </div>
    </main>
  );
}

function RootRouteView() {
  useEffect(() => {
    desktopUiReceipts.rendered();
  }, []);
  useEffect(() => installDesktopPasteAsText(window.desktopBridge, window), []);
  const pathname = useLocation({ select: (location) => location.pathname });
  const { authGateState } = Route.useRouteContext();
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";
  const startsFromSavedContent = authGateState.status === "remembered";
  const startupPhase = useAtomValue(primaryStartupAtom).phase;
  const router = useRouter();
  useEffect(() => {
    if (startupPhase === "passed" || startupPhase === "refused") void router.invalidate();
    // Loading again drops everything held for the server that used to be here.
    if (startupPhase === "changed") window.location.replace(router.history.createHref("/"));
    if (startupPhase === "ended") window.location.replace(router.history.createHref("/pair"));
  }, [router, startupPhase]);
  useEffect(() => {
    // Another tab signed in anew, so what this tab holds is no longer its own.
    const onStorage = () => {
      if (signInMark.hasNewSignIn()) window.location.reload();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(
    () => watchDesktopUi(primaryEnvironmentAuthenticated),
    [primaryEnvironmentAuthenticated],
  );
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      syncBrowserChromeTheme();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [pathname]);

  // The saved content goes at once, without waiting for the route to change.
  if (
    startupPhase === "changed" ||
    startupPhase === "ended" ||
    (startupPhase === "refused" && startsFromSavedContent)
  ) {
    return null;
  }

  if (pathname === "/pair" || pathname === "/connect") {
    return (
      <>
        <DocumentTitleSync />
        <Outlet />
      </>
    );
  }

  // Show onboarding over the workspace, keeping automatic thread navigation
  // and other startup dialogs suspended until setup finishes.
  if (pathname === "/welcome") {
    return (
      <ToastProvider>
        <AnchoredToastProvider>
          <DocumentTitleSync />

          <FontAppearanceSync />
          <CustomSnoozeDialogHost />
          <CommandPalette>
            <AppSidebarLayout>
              <Outlet />
            </AppSidebarLayout>
          </CommandPalette>
        </AnchoredToastProvider>
      </ToastProvider>
    );
  }

  if (
    !primaryEnvironmentAuthenticated &&
    !startsFromSavedContent &&
    authGateState.status !== "hosted-static"
  ) {
    return (
      <>
        <DocumentTitleSync />
        <Outlet />
      </>
    );
  }

  const appShell = (
    <CommandPalette>
      <AppSidebarLayout>
        <Outlet />
      </AppSidebarLayout>
    </CommandPalette>
  );

  return (
    <ToastProvider>
      <AnchoredToastProvider>
        <DocumentTitleSync />

        <FontAppearanceSync />
        <FirstRunGate
          enabled={primaryEnvironmentAuthenticated || startsFromSavedContent}
          hostedStatic={authGateState.status === "hosted-static"}
        >
          {primaryEnvironmentAuthenticated ? <AuthenticatedTracingBootstrap /> : null}
          {primaryEnvironmentAuthenticated ? <DesktopAppActivationCoordinator /> : null}
          <RelayClientInstallDialog />
          <ConnectOnboardingDialog />
          <SshPasswordPromptDialog />
          <SnapShotCoordinator />
          <ThreadNotificationCoordinator />
          <CoordinatorThreadWarmup />
          <AssistantPingToasts />
          <ConfirmDialogHost />
          <AssistantDialogsHost />
          <CustomSnoozeDialogHost />
          <SlowRpcRequestToastCoordinator />
          <ProjectCloneToastCoordinator />
          <HostedStaticEnvironmentBootstrap />
          {primaryEnvironmentAuthenticated ? <EventRouter /> : null}
          {primaryEnvironmentAuthenticated ? <PlanAgentSelectionHeal /> : null}
          {primaryEnvironmentAuthenticated ? <ProviderUpdateLaunchNotification /> : null}
          {appShell}
        </FirstRunGate>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

function FontAppearanceSync() {
  const fontFamilySans = useClientSettings((settings) => settings.fontFamilySans);
  const fontFamilyCode = useClientSettings((settings) => settings.fontFamilyCode);
  const fontFamilyComposer = useClientSettings((settings) => settings.fontFamilyComposer);
  const fontSizeInterface = useClientSettings((settings) => settings.fontSizeInterface);
  const fontSizeCode = useClientSettings((settings) => settings.fontSizeCode);
  const fontSmoothing = useClientSettings((settings) => settings.fontSmoothing);

  useEffect(() => {
    applyAppearanceFontVariables(document.documentElement, {
      sans: fontFamilySans,
      code: fontFamilyCode,
      composer: fontFamilyComposer,
      sizeInterface: fontSizeInterface,
      sizeCode: fontSizeCode,
      smoothing: fontSmoothing,
    });
  }, [
    fontFamilyCode,
    fontFamilyComposer,
    fontFamilySans,
    fontSizeCode,
    fontSizeInterface,
    fontSmoothing,
  ]);

  return null;
}

function DocumentTitleSync() {
  const primaryServerVersion =
    useAtomValue(primaryServerConfigAtom)?.environment.serverVersion ?? null;
  const title = resolveServerBackedAppDisplayName({
    baseName: APP_BASE_NAME,
    fallbackDisplayName: APP_DISPLAY_NAME,
    fallbackStageLabel: APP_STAGE_LABEL,
    primaryServerVersion,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  return null;
}

function HostedStaticEnvironmentBootstrap() {
  const { environments } = useEnvironments();
  const activeEnvironmentId = useActiveEnvironmentId();

  useEffect(() => {
    if (
      environments.some(
        (environment) => environment.entry.target._tag === "PrimaryConnectionTarget",
      )
    ) {
      return;
    }

    if (activeEnvironmentId) {
      return;
    }

    const firstSavedEnvironment = environments[0];
    if (!firstSavedEnvironment) {
      return;
    }

    setActiveEnvironmentId(firstSavedEnvironment.environmentId);
  }, [activeEnvironmentId, environments]);

  return null;
}

const isPrimaryEnvironmentRequestError = Schema.is(PrimaryEnvironmentRequestError);

function RootRouteErrorView({ error }: ErrorComponentProps) {
  useEffect(() => {
    // A committed backend error page waits for retry. The next auth attempt
    // rearms the mount deadline when it settles, even if React then fails.
    if (isPrimaryEnvironmentRequestError(error)) {
      window.desktopUiUpdates?.waitingForAuth?.(true);
    }
  }, [error]);
  const router = useRouter();
  useEffect(() => recoverWhenServerAnswers(error, () => void router.invalidate()), [error, router]);
  const message = errorMessage(error);
  // Router pathname rather than window.location: desktop uses hash history, where the window path is always "/".
  const pathname = useLocation({ select: (location) => location.pathname });
  const report = useMemo(() => errorReport(error, pathname), [error, pathname]);

  return (
    <StandalonePage tone="error">
      <StandalonePageHeader
        eyebrow={APP_DISPLAY_NAME}
        title="Something went wrong."
        description={message}
      />

      <div className="mt-5 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void router.invalidate()}>
          Try again
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          Reload app
        </Button>
        <CopyErrorButton report={report} />
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
        <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">Error report</p>
        <pre className="max-h-64 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/85">
          {report}
        </pre>
      </div>
    </StandalonePage>
  );
}

/** Copies the full error report and swaps to a check mark for a moment as confirmation. */
function CopyErrorButton({ report }: { report: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "error-report" });

  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(report)}>
      {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      {isCopied ? "Copied" : "Copy error"}
    </Button>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "An unexpected router error occurred.";
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return "No additional error details are available.";
  }
}

const MAX_ERROR_CAUSE_DEPTH = 5;

/**
 * Full error text for bug reports: app build, page path, time, then the stack
 * and any cause chain. Takes the pathname only so tokens in the query never
 * land on the clipboard.
 */
function errorReport(error: unknown, pathname: string): string {
  const lines = [
    `${APP_DISPLAY_NAME} ${APP_VERSION}`,
    `Path: ${pathname}`,
    `Time: ${new Date().toISOString()}`,
    "",
    errorDetails(error),
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    lines.push("", "Caused by:", errorDetails(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}

function AuthenticatedTracingBootstrap() {
  useEffect(() => {
    void configureClientTracing();
  }, []);

  return null;
}

function EventRouter() {
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironment = usePrimaryEnvironment();
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const serverConfig = useAtomValue(primaryServerConfigAtom);
  const serverConfigEvent = useAtomValue(primaryServerConfigEventAtom);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const handledConfigEventRef = useRef(serverConfigEvent);
  const [keybindingsToastController] = useState<KeybindingsUpdateToastController>(() =>
    createKeybindingsUpdateToastController({}),
  );

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    setActiveEnvironmentId(payload.environment.environmentId);
    if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
      return;
    }
    const bootstrapProject = readProject(
      scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
    );
    const bootstrapProjectKey =
      (bootstrapProject
        ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
        : null) ??
      (serverConfig?.cwd
        ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
        : null) ??
      scopedProjectKey(
        scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
      );
    useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);
  });

  const handleServerConfigUpdated = useEffectEvent(() => {
    const decision = keybindingsToastController.handle(serverConfigEvent);
    if (!decision) {
      return;
    }

    if (decision._tag === "Success") {
      toastManager.add({
        type: "success",
        title: "Keybindings updated",
        description: "Keybindings configuration reloaded successfully.",
      });
      return;
    }

    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "Invalid keybindings configuration",
        description: decision.message,
        actionVariant: "outline",
        actionProps: {
          children: "Open keybindings.json",
          onClick: () => {
            if (!serverConfig || !primaryEnvironment) {
              return;
            }

            const editor = resolveAndPersistPreferredEditor(serverConfig.availableEditors);
            if (!editor) {
              return;
            }
            void (async () => {
              const result = await openInEditor({
                environmentId: primaryEnvironment.environmentId,
                input: {
                  cwd: serverConfig.keybindingsConfigPath,
                  editor,
                },
              });
              if (result._tag === "Success") {
                return;
              }
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Unable to open keybindings file",
                  description:
                    error instanceof Error ? error.message : "Unknown error opening file.",
                }),
              );
            })();
          },
        },
      }),
    );
  });

  useEffect(() => {
    if (!serverConfig) {
      return;
    }

    setActiveEnvironmentId(serverConfig.environment.environmentId);
  }, [serverConfig]);

  useEffect(() => {
    if (
      primaryEnvironment?.connection.phase !== "connected" ||
      primaryEnvironment.environmentId !== serverConfig?.environment.environmentId ||
      primaryEnvironment.environmentId !== serverWelcome?.environment.environmentId
    )
      return;
    return window.desktopUiUpdates?.onEvidenceProbe?.(desktopUiReceipts.evidenceReady);
  }, [
    primaryEnvironment?.connection.phase,
    primaryEnvironment?.environmentId,
    serverConfig?.environment.environmentId,
    serverWelcome?.environment.environmentId,
  ]);

  useEffect(() => {
    desktopUiReceipts.authenticatedWelcome(
      serverWelcome?.environment.environmentId,
      serverConfig?.environment.environmentId,
    );
    return () => desktopUiReceipts.authenticatedWelcome(undefined, undefined);
  }, [serverWelcome, serverConfig]);

  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  useEffect(() => {
    if (serverConfigEvent === null || handledConfigEventRef.current === serverConfigEvent) {
      return;
    }
    handledConfigEventRef.current = serverConfigEvent;
    handleServerConfigUpdated();
  }, [serverConfigEvent]);

  return null;
}
