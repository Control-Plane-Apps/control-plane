import { useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { type ProviderInstanceId } from "@t3tools/contracts";

import { primaryServerProvidersAtom, serverEnvironment } from "../state/server";
import { usePrimaryEnvironment } from "../state/environments";
import { useDismissedProviderUpdateNotificationKeys } from "../providerUpdateDismissal";
import {
  showProviderUpdatePrompt,
  closeProviderUpdatePrompt,
} from "./sidebar/SidebarProviderUpdatePrompt";
import {
  canOneClickUpdateProviderCandidate,
  collectManualProviderUpdateCommands,
  collectProviderUpdateCandidates,
  collectUpdatedProviderSnapshots,
  firstFailedProviderUpdateMessage,
  getProviderUpdateInitialToastView,
  getProviderUpdateProgressToastView,
  getProviderUpdateRejectedToastView,
  providerUpdateNotificationKey,
  shouldShowPrimaryProviderUpdateToast,
  type ProviderUpdateToastView,
} from "./ProviderUpdateLaunchNotification.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { useAtomCommand } from "../state/use-atom-command";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";

const seenProviderUpdateNotificationKeys = new Set<string>();
type ProviderUpdateToastId = ReturnType<typeof toastManager.add>;

type ActiveProviderUpdateToast =
  | { readonly kind: "prompt"; readonly key: string }
  | {
      readonly kind: "update";
      readonly key: string;
      readonly providerInstanceIds: ReadonlySet<ProviderInstanceId>;
      readonly providerCount: number;
    };

function reportProviderUpdateError(input: {
  readonly view: ProviderUpdateToastView;
  readonly openSettings: () => void;
}) {
  // The sidebar pill already renders progress, success and unchanged results.
  if (input.view.type !== "error") return;

  let toastId!: ProviderUpdateToastId;
  toastId = toastManager.add(
    stackedThreadToast({
      type: input.view.type,
      title: input.view.title,
      description: input.view.description,
      timeout: 0,
      actionProps: {
        children: "Settings",
        onClick: () => {
          toastManager.close(toastId);
          input.openSettings();
        },
      },
      actionVariant: "outline",
      data: {
        hideCopyButton: true,
      },
    }),
  );
}

/**
 * The single-prompt provider update notification used when there is only one
 * local environment (no WSL backend). Non-WSL users see exactly this flow — the
 * per-environment split is gated behind WSL presence.
 */
export function ProviderUpdatePrimaryNotification() {
  const navigate = useNavigate();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const primaryEnvironment = usePrimaryEnvironment();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const activeToastRef = useRef<ActiveProviderUpdateToast | null>(null);
  const { dismissedNotificationKeys, dismissNotificationKey } =
    useDismissedProviderUpdateNotificationKeys();

  // If this flow unmounts (e.g. a WSL backend appears and we switch to the
  // per-environment popover), close any prompt it owns so it does not linger.
  useEffect(() => {
    return () => {
      const activeToast = activeToastRef.current;
      if (activeToast?.kind === "prompt") {
        seenProviderUpdateNotificationKeys.delete(activeToast.key);
        closeProviderUpdatePrompt(activeToast.key);
      }
      activeToastRef.current = null;
    };
  }, []);

  const updateProviders = useMemo(() => collectProviderUpdateCandidates(providers), [providers]);
  const notificationKey = useMemo(
    () => providerUpdateNotificationKey(updateProviders),
    [updateProviders],
  );
  const oneClickProviders = useMemo(
    () =>
      updateProviders.filter((provider) => canOneClickUpdateProviderCandidate(provider, providers)),
    [providers, updateProviders],
  );

  const openProviderSettings = useCallback(
    (instanceId?: ProviderInstanceId) => {
      void navigate({
        to: "/settings/providers",
        ...(instanceId ? { search: { instanceId } } : {}),
      });
    },
    [navigate],
  );

  useEffect(() => {
    const activeToast = activeToastRef.current;
    if (activeToast?.kind !== "update") {
      return;
    }

    const activeProviders = providers.filter((provider) =>
      activeToast.providerInstanceIds.has(provider.instanceId),
    );
    const view = getProviderUpdateProgressToastView({
      providers: activeProviders,
      providerCount: activeToast.providerCount,
    });
    if (!shouldShowPrimaryProviderUpdateToast(view)) {
      return;
    }

    reportProviderUpdateError({ view, openSettings: () => openProviderSettings() });
    activeToastRef.current = null;
  }, [providers, openProviderSettings]);

  useEffect(() => {
    const activeToast = activeToastRef.current;
    if (activeToast?.kind === "prompt" && activeToast.key !== notificationKey) {
      closeProviderUpdatePrompt(activeToast.key);
      activeToastRef.current = null;
    }

    if (
      !notificationKey ||
      dismissedNotificationKeys.has(notificationKey) ||
      seenProviderUpdateNotificationKeys.has(notificationKey) ||
      activeToastRef.current
    ) {
      return;
    }

    seenProviderUpdateNotificationKeys.add(notificationKey);

    const initialView = getProviderUpdateInitialToastView({ updateProviders, oneClickProviders });

    let updateStarted = false;

    const runUpdates = () => {
      if (updateStarted || oneClickProviders.length === 0 || !primaryEnvironment) {
        return;
      }
      updateStarted = true;

      const providerCount = oneClickProviders.length;
      const providerInstanceIds = new Set(oneClickProviders.map((provider) => provider.instanceId));
      const activeUpdate: ActiveProviderUpdateToast = {
        kind: "update",
        key: notificationKey,
        providerInstanceIds,
        providerCount,
      };
      activeToastRef.current = activeUpdate;

      closeProviderUpdatePrompt(notificationKey);

      void (async () => {
        const results = [];
        for (const provider of oneClickProviders) {
          results.push(
            await updateProvider({
              environmentId: primaryEnvironment.environmentId,
              input: {
                provider: provider.driver,
                instanceId: provider.instanceId,
              },
            }),
          );
        }

        const activeUpdateToast = activeToastRef.current;
        if (activeUpdateToast !== activeUpdate) {
          return;
        }

        const failedMessage = firstFailedProviderUpdateMessage(results);
        if (failedMessage) {
          reportProviderUpdateError({
            view: getProviderUpdateRejectedToastView(providerCount, failedMessage),
            openSettings: () => openProviderSettings(),
          });
          activeToastRef.current = null;
          return;
        }

        const updatedProviderSnapshots = collectUpdatedProviderSnapshots({
          results,
          providerInstanceIds,
        });
        const view = getProviderUpdateProgressToastView({
          providers: updatedProviderSnapshots,
          providerCount,
        });
        if (shouldShowPrimaryProviderUpdateToast(view)) {
          reportProviderUpdateError({ view, openSettings: () => openProviderSettings() });
          activeToastRef.current = null;
        }
      })();
    };

    // Installs Control Plane cannot update leave the user with a command to
    // run. Acting on the prompt (copying it or opening its settings) counts as
    // seeing this version, so the prompt does not return until a newer one.
    const manualCommands = collectManualProviderUpdateCommands(updateProviders, oneClickProviders);
    const actOnPrompt = () => {
      closeProviderUpdatePrompt(notificationKey);
      activeToastRef.current = null;
      if (manualCommands.length > 0) {
        dismissNotificationKey(notificationKey);
      }
    };
    const copyManualCommands = () => {
      const text = manualCommands.map(({ command }) => command).join("\n");
      void writeTextToClipboard(text).then(
        () => {
          actOnPrompt();
          toastManager.add({
            type: "success",
            title: manualCommands.length === 1 ? "Update command copied" : "Update commands copied",
            description: "Paste it into Terminal and press Return.",
          });
        },
        (error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not copy the update command",
              description: error instanceof Error ? error.message : "Clipboard access failed.",
            }),
          );
        },
      );
    };

    showProviderUpdatePrompt({
      key: notificationKey,
      title: initialView.title,
      description: initialView.description,
      onSettings: () => {
        actOnPrompt();
        openProviderSettings(manualCommands[0]?.provider.instanceId);
      },
      ...(oneClickProviders.length ? { onUpdate: runUpdates } : {}),
      ...(manualCommands.length
        ? {
            copyAction: {
              label: manualCommands.length === 1 ? "Copy command" : "Copy commands",
              onCopy: copyManualCommands,
            },
          }
        : {}),
      onDismiss: () => {
        activeToastRef.current = null;
        dismissNotificationKey(notificationKey);
      },
    });
    activeToastRef.current = { kind: "prompt", key: notificationKey };
  }, [
    updateProvider,
    dismissNotificationKey,
    dismissedNotificationKeys,
    notificationKey,
    oneClickProviders,
    openProviderSettings,
    primaryEnvironment,
    updateProviders,
  ]);

  return null;
}
