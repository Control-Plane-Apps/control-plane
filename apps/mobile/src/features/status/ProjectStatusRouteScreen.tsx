import { Platform, Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { LinkedBoard } from "../assistant/AssistantBoardSections";
import { useMobileStatusOverview } from "../assistant/useMobileNeedsYou";
import { useNeedsYouActions } from "../assistant/useNeedsYouActions";
import { projectSourceLabel } from "@t3tools/contracts";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts";
import {
  summaryPageBackLabel,
  summaryPageParent,
  type SummaryPage,
} from "@t3tools/client-runtime/state/projectSummary";
import { useCallback, useState } from "react";

import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProject } from "../../state/entities";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { ProjectSummaryPhone } from "./ProjectSummaryPhone";
import type { StatusReplyTag } from "./projectStatus.logic";
import { setStatusReplyTag } from "./statusReplyStore";
import { ProjectStatusRefreshButton } from "./StatusRefreshButton";
import { FloatingHeader, HeaderCircleButton } from "./statusUi";

import {
  SUMMARY_SHEET_TOP,
  clampSummarySheetDragOffset,
  shouldDismissSummarySheet,
  computeSummarySheetBackdropOpacity,
} from "./summarySheet.logic";

export const isSummarySheet = Platform.OS === "ios" && !Platform.isPad;

type ProjectStatusRouteParams = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly homeId?: string;
};

/** Opens a Status reply in the coordinator composer, preserving existing draft text. */
export function prepareStatusReply(
  project: EnvironmentProject,
  tag: StatusReplyTag,
  draft?: string,
): ThreadId | null {
  const coordinatorThreadId = project.assistant?.coordinatorThreadId;
  if (coordinatorThreadId === undefined) return null;
  const threadKey = scopedThreadKey(project.environmentId, coordinatorThreadId);
  setStatusReplyTag(threadKey, tag);
  if (draft !== undefined && getComposerDraftSnapshot(threadKey).text.trim().length === 0) {
    setComposerDraftText(threadKey, draft);
  }
  return coordinatorThreadId;
}

export function ProjectStatusRouteScreen({ route }: StaticScreenProps<ProjectStatusRouteParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const project = useProject(
    scopeProjectRef(
      EnvironmentId.make(route.params.environmentId),
      ProjectId.make(route.params.projectId),
    ),
  );

  const overview = useMobileStatusOverview(
    route.params.homeId ? EnvironmentId.make(route.params.homeId) : null,
  );
  const linked = overview.boards.find(
    (board) =>
      board.environmentId === route.params.environmentId &&
      board.projectId === route.params.projectId,
  );
  const actions = useNeedsYouActions();
  const returnToThread = useCallback(
    (threadId: ThreadId) => {
      if (project === null) return;
      const state = navigation.getState();
      const below = state?.routes[(state?.index ?? 0) - 1];
      const params = below?.params as { threadId?: string; environmentId?: string } | undefined;
      navigation.goBack();
      if (
        below?.name !== "Thread" ||
        params?.threadId !== threadId ||
        params.environmentId !== project.environmentId
      ) {
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: String(project.environmentId),
            threadId: String(threadId),
          }),
        );
      }
    },
    [navigation, project],
  );

  const dragY = useSharedValue(0);
  const { height } = useWindowDimensions();
  const backdrop = useAnimatedStyle(() => ({
    opacity: computeSummarySheetBackdropOpacity(dragY.value, height - SUMMARY_SHEET_TOP),
  }));
  const close = useCallback(() => navigation.goBack(), [navigation]);
  const swipeToClose = Gesture.Pan()
    .activeOffsetY(12)
    .failOffsetX([-20, 20])
    .onUpdate((event) => {
      dragY.value = clampSummarySheetDragOffset(event.translationY);
    })
    .onEnd((event, success) => {
      if (success && shouldDismissSummarySheet(event.translationY, event.velocityY)) {
        runOnJS(close)();
      } else {
        dragY.value = withSpring(0);
      }
    });
  const followFinger = useAnimatedStyle(() => ({ transform: [{ translateY: dragY.value }] }));
  // One row opens one thing; the left button leads back while a page is open.
  const [page, setPage] = useState<SummaryPage | null>(null);

  const content = (
    <Animated.View
      className={
        isSummarySheet ? "flex-1 overflow-hidden rounded-t-[38px] bg-screen" : "flex-1 bg-screen"
      }
      style={[
        isSummarySheet ? { marginTop: SUMMARY_SHEET_TOP } : { paddingTop: insets.top },
        followFinger,
      ]}
      accessibilityViewIsModal={isSummarySheet}
      onAccessibilityEscape={isSummarySheet ? close : undefined}
    >
      {linked && (project === null || !overview.directIds?.has(linked.environmentId)) ? (
        <ScrollView>
          <FloatingHeader
            left={<HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />}
            title="Summary"
          />
          <LinkedBoard board={linked} actions={actions} overview={overview} />
        </ScrollView>
      ) : project === null ? (
        isSummarySheet ? (
          <FloatingHeader
            left={<HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />}
            title="Summary"
          />
        ) : null
      ) : (
        <>
          <GestureDetector gesture={swipeToClose}>
            <View>
              <FloatingHeader
                left={
                  page === null ? (
                    <HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />
                  ) : (
                    <HeaderCircleButton
                      label={`Back to ${summaryPageBackLabel(page)}`}
                      icon="chevron.left"
                      onPress={() => setPage(summaryPageParent(page))}
                    />
                  )
                }
                title={
                  page === null ? (
                    <Text
                      accessibilityRole="header"
                      accessibilityLabel={`${projectSourceLabel(project)} Summary`}
                      className="text-[17px] leading-[22px] font-t3-semibold"
                    >
                      Summary
                    </Text>
                  ) : (
                    ""
                  )
                }
                right={
                  page === null ? (
                    <ProjectStatusRefreshButton project={project} variant="circle" />
                  ) : (
                    <HeaderCircleButton label="Close" glyph="close" onPress={close} />
                  )
                }
              />
            </View>
          </GestureDetector>
          <ProjectSummaryPhone
            project={project}
            page={page}
            onOpen={setPage}
            onReply={(tag, draft) => {
              const threadId = prepareStatusReply(project, tag, draft);
              if (threadId !== null) returnToThread(threadId);
            }}
            onOpenThread={(threadId) => {
              navigation.goBack();
              navigation.dispatch(
                StackActions.push("Thread", {
                  environmentId: String(project.environmentId),
                  threadId: String(threadId),
                }),
              );
            }}
          />
        </>
      )}
      {isSummarySheet && (
        <View
          pointerEvents="none"
          className="absolute inset-0 rounded-t-[38px] border border-hairline"
        />
      )}
    </Animated.View>
  );
  if (!isSummarySheet) return content;
  return (
    <View className="flex-1">
      <Animated.View
        className="absolute inset-0"
        style={[{ backgroundColor: "rgba(0,0,0,0.18)" }, backdrop]}
      >
        <Pressable accessible={false} className="flex-1" onPress={close} />
      </Animated.View>
      {content}
    </View>
  );
}
