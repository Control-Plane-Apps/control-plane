import { ScrollView } from "react-native";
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
import { View } from "react-native";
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

// Fork-owned. Status, full screen over the coordinator thread (phone).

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

  // Full screen, not a sheet: a downward swipe on the header closes it, and
  // the screen follows the finger until it lets go.
  const dragY = useSharedValue(0);
  const close = useCallback(() => navigation.goBack(), [navigation]);
  const swipeToClose = Gesture.Pan()
    .activeOffsetY(12)
    .failOffsetX([-20, 20])
    .onUpdate((event) => {
      dragY.value = Math.max(0, event.translationY);
    })
    .onEnd((event) => {
      if (event.translationY > 90 || event.velocityY > 900) {
        runOnJS(close)();
      } else {
        dragY.value = withSpring(0);
      }
    });
  const followFinger = useAnimatedStyle(() => ({ transform: [{ translateY: dragY.value }] }));
  // One row opens one thing; the left button leads back while a page is open.
  const [page, setPage] = useState<SummaryPage | null>(null);

  return (
    <Animated.View className="flex-1 bg-screen" style={[{ paddingTop: insets.top }, followFinger]}>
      {linked && (project === null || !overview.directIds?.has(linked.environmentId)) ? (
        <ScrollView>
          <FloatingHeader
            left={<HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />}
            title="Summary"
          />
          <LinkedBoard board={linked} actions={actions} overview={overview} />
        </ScrollView>
      ) : project === null ? null : (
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
    </Animated.View>
  );
}
