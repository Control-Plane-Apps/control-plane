import { ScrollView } from "react-native";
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
  return (
    <ScrollView className="flex-1 bg-screen" contentInsetAdjustmentBehavior="automatic">
      <FloatingHeader
        left={
          <HeaderCircleButton
            label="Close Status"
            glyph="close"
            onPress={() => navigation.goBack()}
          />
        }
        title="Status"
      />
      {!direct && linked ? (
        <LinkedBoard board={linked} actions={actions} overview={overview} />
      ) : (
        <Text className="p-4 text-foreground-muted">
          {direct && coordinator ? "Opening Status…" : "Waiting for the Project board."}
        </Text>
      )}
    </ScrollView>
  );
}
