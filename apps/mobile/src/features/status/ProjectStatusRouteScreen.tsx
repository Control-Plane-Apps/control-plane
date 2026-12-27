import { Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SUMMARY_SHEET_TOP } from "./summarySheet.logic";
import { useEffect } from "react";
import { LinkedBoard } from "../assistant/AssistantBoardSections";
import { useMobileStatusOverview } from "../assistant/useMobileNeedsYou";
import { useNeedsYouActions } from "../assistant/useNeedsYouActions";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentProject } from "@cp/client-runtime/state/shell";
import { scopeProjectRef } from "@cp/client-runtime/environment";
import { EnvironmentId, ProjectId, type ThreadId } from "@cp/contracts";
import { AppText as Text } from "../../components/AppText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useProject } from "../../state/entities";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { summaryCoordinatorAction } from "./summaryNavigation";

import type { StatusReplyTag } from "./projectStatus.logic";
import { setStatusReplyTag } from "./statusReplyStore";

import { FloatingHeader, HeaderCircleButton } from "./statusUi";

export const isSummarySheet = Platform.OS === "ios" && !Platform.isPad;

type ProjectStatusRouteParams = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly homeId?: string;
  readonly statusId?: string;
  readonly openedAt?: string | undefined;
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
  const { environmentId, homeId, statusId, openedAt } = route.params;
  const coordinator = project?.assistant?.coordinatorThreadId;
  const direct =
    !homeId || (!!coordinator && overview.directIds.has(EnvironmentId.make(environmentId)));
  useEffect(() => {
    if (!direct || !coordinator) return;
    navigation.dispatch(
      summaryCoordinatorAction(navigation.getState(), environmentId, coordinator, false, {
        statusId,
        openedAt,
      }),
    );
  }, [direct, coordinator, navigation, environmentId, statusId, openedAt]);
  const insets = useSafeAreaInsets();
  const close = () => navigation.goBack();
  if (direct && coordinator) return null;
  const content = (
    <View
      className={
        isSummarySheet ? "flex-1 overflow-hidden rounded-t-[38px] bg-screen" : "flex-1 bg-screen"
      }
      style={isSummarySheet ? { marginTop: SUMMARY_SHEET_TOP } : { paddingTop: insets.top }}
      accessibilityViewIsModal={isSummarySheet}
      onAccessibilityEscape={isSummarySheet ? close : undefined}
    >
      <ScrollView>
        <FloatingHeader
          left={<HeaderCircleButton label="Close Summary" glyph="close" onPress={close} />}
          title="Summary"
        />
        {!direct && linked ? (
          <LinkedBoard board={linked} actions={actions} overview={overview} />
        ) : (
          <Text className="p-4 text-foreground-muted">Waiting for the Project board.</Text>
        )}
      </ScrollView>
      {isSummarySheet && (
        <View
          pointerEvents="none"
          className="absolute inset-0 rounded-t-[38px] border border-hairline"
        />
      )}
    </View>
  );
  if (!isSummarySheet) return content;
  return (
    <View className="flex-1">
      <Pressable
        accessible={false}
        className="absolute inset-0"
        style={{ backgroundColor: "rgba(0,0,0,0.18)" }}
        onPress={close}
      />
      {content}
    </View>
  );
}
