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
import { useCallback } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { ProjectMark } from "../../components/ProjectMark";
import { AppText as Text } from "../../components/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProject } from "../../state/entities";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { symbol } from "../tasks/taskUi";
import { ProjectStatusPanel } from "./ProjectStatusPanel";
import type { StatusReplyTag } from "./projectStatus.logic";
import { setStatusReplyTag } from "./statusReplyStore";
import { ProjectStatusRefreshButton } from "./StatusRefreshButton";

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

  return (
    <Animated.View className="flex-1 bg-screen" style={[{ paddingTop: insets.top }, followFinger]}>
      {linked && (project === null || !overview.directIds?.has(linked.environmentId)) ? (
        <ScrollView>
          <Pressable
            accessibilityRole="button"
            onPress={close}
            className="min-h-11 justify-center px-4"
          >
            <Text>Close Status</Text>
          </Pressable>
          <LinkedBoard board={linked} actions={actions} overview={overview} />
        </ScrollView>
      ) : project === null ? null : (
        <>
          <GestureDetector gesture={swipeToClose}>
            <View className="h-[52px] flex-row items-center gap-2.5 px-3.5">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close Status"
                hitSlop={4}
                onPress={close}
                className="size-9 items-center justify-center rounded-full border border-border bg-card"
              >
                <SymbolView
                  name={symbol("xmark", "close")}
                  size={17}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                />
              </Pressable>
              <View className="flex-1 flex-row items-center justify-center gap-2">
                <ProjectMark
                  projectId={project.id}
                  projectTitle={project.title}
                  assistant={project.assistant}
                  mark={project.mark}
                  size={22}
                />
                <Text
                  accessibilityRole="header"
                  accessibilityLabel={`${projectSourceLabel(project)} Status`}
                  className="text-[16px] font-t3-semibold"
                >
                  Status
                </Text>
              </View>
              <View className="w-9" />
            </View>
          </GestureDetector>
          <ProjectStatusPanel
            sectionAction={<ProjectStatusRefreshButton project={project} variant="section" />}
            project={project}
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
