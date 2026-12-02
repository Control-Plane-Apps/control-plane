import { useNavigation, type NavigationState } from "@react-navigation/native";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Platform, Pressable, View } from "react-native";

import { AppText } from "../../components/AppText";
import { useConnectionStatusVisible } from "../connection/useConnectionStatusVisible";
import { useInitialLaunchIntent } from "../../lib/initialLaunchIntent";
import { useEnvironments } from "../../state/environments";
import { selectIncomingShareAttachmentsForServer } from "./incoming-share-model";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  mergeComposerDraftContent,
  scheduleUnusedComposerAttachmentCleanup,
  waitForComposerDraftsLoaded,
  getComposerDraftImportKey,
} from "../../state/use-composer-drafts";
import { useOpenAssistant } from "../assistant/useAssistantEntry";
import { useIncomingShare } from "./IncomingShareProvider";
import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  transitionIncomingSharePresentation,
} from "./incoming-share-presentation";

export function IncomingShareNavigation({ state }: { readonly state: NavigationState }) {
  const navigation = useNavigation();
  const intent = useInitialLaunchIntent();
  const { pendingShare, consumeShare, isLoading, initialShareIds } = useIncomingShare();
  const { environments } = useEnvironments();
  const sheetWasVisible = useRef(false);
  const receivedOn = useRef<{
    id: string;
    route: NavigationState["routes"][number] | undefined;
  } | null>(null);
  const importing = useRef(new Set<string>());
  const presentation = useRef(EMPTY_INCOMING_SHARE_PRESENTATION_STATE);
  const [attempt, retry] = useState(0);
  const started = useRef<string | null>(null);
  const share = pendingShare;
  const dismiss = useCallback(() => {
    if (!share) return;
    void consumeShare(share.id)
      .then(() => scheduleUnusedComposerAttachmentCleanup(share.attachments))
      .catch((error: Error) => Alert.alert("Could not dismiss shared content", error.message));
  }, [consumeShare, share]);
  const onUnavailable = useCallback(
    (message: string) => {
      if (!share || (intent === "target" && initialShareIds.includes(share.id))) return;
      Alert.alert("Shared content is waiting", message, [
        { text: "Keep for later", style: "cancel" },
        { text: "Dismiss share", onPress: dismiss },
        { text: "Retry", onPress: () => retry((n) => n + 1) },
      ]);
    },
    [dismiss, initialShareIds, intent, share],
  );
  const onOpenThread = useCallback(
    (thread: { environmentId: EnvironmentId; id: ThreadId }) => {
      if (!share || importing.current.has(share.id)) return;
      const selected = selectIncomingShareAttachmentsForServer({
        attachments: share.attachments,
        serverConfig:
          environments.find((e) => e.environmentId === thread.environmentId)?.serverConfig ?? null,
      });
      if (selected.status === "pending") return;
      const originalRoute = receivedOn.current?.route;
      importing.current.add(share.id);
      void (async () => {
        await waitForComposerDraftsLoaded();
        // A pre-update import may already have committed to its reserved project before termination.
        const destinationKey =
          getComposerDraftImportKey(share.id) ?? scopedThreadKey(thread.environmentId, thread.id);
        const result = await mergeComposerDraftContent(destinationKey, {
          sourceShareId: share.id,
          text: share.text,
          attachments: selected.attachments,
        });
        await consumeShare(share.id);
        scheduleUnusedComposerAttachmentCleanup(share.attachments);
        const current = navigation.getState();
        const activeRoute = current?.routes[current.index];
        // A link or tap received during draft hydration owns the newer route.
        if (
          activeRoute?.key === originalRoute?.key &&
          activeRoute?.params === originalRoute?.params &&
          !(intent === "target" && initialShareIds.includes(share.id))
        ) {
          navigation.navigate("Thread", {
            environmentId: thread.environmentId,
            threadId: thread.id,
          });
        }
        const warnings = [...share.warnings, ...selected.warnings];
        if (result.skippedAttachmentCount) warnings.push("The draft reached its attachment limit.");
        if (warnings.length) Alert.alert("Some shared content was skipped", warnings.join("\n"));
      })()
        .catch((error: Error) => {
          Alert.alert("Could not import shared content", error.message, [
            { text: "Dismiss", onPress: dismiss },
            { text: "Retry", onPress: () => retry((n) => n + 1) },
          ]);
        })
        .finally(() => importing.current.delete(share.id));
    },
    [consumeShare, dismiss, environments, initialShareIds, intent, navigation, share],
  );
  const assistant = useOpenAssistant({ onOpenThread, quiet: true, onUnavailable });
  const waitingForAssistant =
    Platform.OS === "ios" &&
    !Platform.isPad &&
    share !== null &&
    !assistant?.environmentId &&
    state.routes[state.index]?.name === "Home" &&
    intent === "default";
  const showWaiting = useConnectionStatusVisible(waitingForAssistant, false, share?.id ?? null);
  useEffect(() => {
    if (isLoading || intent === "pending") return;
    if (!share) {
      started.current = null;
      presentation.current = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
      return;
    }
    if (Platform.OS === "ios" && !Platform.isPad) {
      if (receivedOn.current?.id !== share.id) {
        receivedOn.current = { id: share.id, route: state.routes[state.index] };
      }
      if (
        share.attachments.some((a) => a.type === "file") &&
        !environments.find((e) => e.environmentId === assistant?.environmentId)?.serverConfig
      )
        return;
      const key = JSON.stringify([
        share.id,
        assistant?.environmentId,
        Boolean(assistant?.project),
        attempt,
      ]);
      if (
        !assistant?.environmentId ||
        assistant.pending ||
        assistant.opening ||
        started.current === key
      )
        return;
      started.current = key;
      assistant.open();
      return;
    }
    if (intent === "target" && initialShareIds.includes(share.id)) return;
    const sheetVisible = state.routes[state.index]?.name === "NewTaskSheet";
    if (presentation.current.presentedShareId && !sheetWasVisible.current && !sheetVisible) return;
    sheetWasVisible.current = sheetVisible;
    const transition = transitionIncomingSharePresentation(presentation.current, {
      isShareSheetPresented: state.routes[state.index]?.name === "NewTaskSheet",
      pendingShareId: share.id,
    });
    const previous = presentation.current;
    presentation.current = transition.state;
    if (transition.state.dismissedShareId === share.id && previous.dismissedShareId !== share.id) {
      void consumeShare(share.id)
        .then(() => scheduleUnusedComposerAttachmentCleanup(share.attachments))
        .catch((error: Error) => Alert.alert("Could not dismiss shared content", error.message));
    }
    if (transition.shareIdToPresent)
      navigation.navigate("NewTaskSheet", {
        screen: "NewTask",
        params: { incomingShareId: share.id },
      });
  }, [
    assistant,
    attempt,
    consumeShare,
    environments,
    initialShareIds,
    intent,
    isLoading,
    navigation,
    share,
    state,
  ]);
  if (!showWaiting) return null;
  return (
    <View className="flex-row items-center justify-between bg-sheet-solid px-4 py-2">
      <AppText className="text-xs">Shared content is waiting for the Assistant.</AppText>
      <Pressable accessibilityRole="button" onPress={dismiss} className="p-2">
        <AppText className="text-xs text-primary">Dismiss share</AppText>
      </Pressable>
    </View>
  );
}
