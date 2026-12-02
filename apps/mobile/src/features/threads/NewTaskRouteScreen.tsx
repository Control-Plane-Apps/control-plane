import { isIPhone } from "../../lib/isIPhone";
import { projectSourceLabel } from "@t3tools/contracts";
import { NewTaskDraftScreen } from "./NewTaskDraftScreen";
import { MaterialListRow } from "../../components/MaterialListRow";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { SymbolView } from "../../components/AppSymbol";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useEffect, useRef } from "react";
import { ActivityIndicator, Alert, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { MaterialScreenContent } from "../../components/MaterialScreenContent";
import { MaterialButton } from "../../components/MaterialButton";
import { ScreenScrollView as ScrollView } from "../../components/ScreenScrollView";
import { AppText as Text } from "../../components/AppText";
import { TryDemoButton } from "../demo/TryDemoButton";
import { ProjectMark } from "../../components/ProjectMark";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useProjects } from "../../state/entities";
import type { WorkspaceState } from "../../state/workspaceModel";
import { useWorkspaceState } from "../../state/workspace";
import { useConnectionStatusVisible } from "../connection/useConnectionStatusVisible";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useIncomingShare } from "../sharing/IncomingShareProvider";
import { useNewTaskFlow } from "./new-task-flow-provider";
import { getProjectScopeSelectionTarget } from "./new-task-project-selection";
import { setAddProjectClosesSheet } from "../projects/AddProjectScreen.logic";

type NewTaskRouteParams = {
  readonly chooseDestination?: boolean;
  readonly returnToDraft?: boolean;
  readonly incomingShareId?: string | string[];
};

function deriveProjectEmptyState(catalogState: WorkspaceState): {
  readonly title: string;
  readonly detail: string;
  readonly loading: boolean;
} {
  if (catalogState.isLoadingConnections) {
    return {
      title: "Loading environments",
      detail: "Checking saved environments on this device.",
      loading: true,
    };
  }

  if (!catalogState.hasConnections) {
    return {
      title: "No environments connected",
      detail: "Add an environment before creating a task.",
      loading: false,
    };
  }

  if (
    (catalogState.connectionState === "available" ||
      catalogState.connectionState === "offline" ||
      catalogState.connectionState === "error") &&
    !catalogState.hasLoadedShellSnapshot
  ) {
    return {
      title: "Environment unavailable",
      detail:
        catalogState.connectionError ??
        "The saved environment is offline. Check the URL or start the environment, then retry.",
      loading: false,
    };
  }

  if (
    catalogState.hasConnectingEnvironment &&
    !catalogState.hasLoadedShellSnapshot &&
    catalogState.connectionError === null
  ) {
    return {
      title: "Connecting to environment",
      detail: isIPhone
        ? "Loading Projects from the saved environment."
        : "Loading workspaces from the saved environment.",
      loading: true,
    };
  }

  return {
    title: isIPhone ? "No Projects yet" : "No workspaces found",
    detail: isIPhone
      ? "Create a Project to get started."
      : "The connected environment did not report any workspaces.",
    loading: false,
  };
}

export function NewTaskRouteScreen(props: StaticScreenProps<NewTaskRouteParams | undefined>) {
  if (isIPhone && !props.route.params?.chooseDestination) return <NewTaskDraftScreen />;
  return <TaskDestinationPicker {...props} />;
}

function TaskDestinationPicker({ route }: StaticScreenProps<NewTaskRouteParams | undefined>) {
  const projects = useProjects();
  const { projectScopes, selectedEnvironmentId, setProject } = useNewTaskFlow();
  const { state: catalogState } = useWorkspaceState();
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  const { getShare, releaseShareReservation } = useIncomingShare();
  const routeShareId = Array.isArray(route.params?.incomingShareId)
    ? route.params.incomingShareId[0]
    : route.params?.incomingShareId;
  const incomingShare = !isIPhone && routeShareId ? getShare(routeShareId) : null;
  const incomingShareSubtitle = incomingShare
    ? incomingShare.attachments.length === 0
      ? "Choose a workspace for what you shared"
      : incomingShare.attachments.length === 1
        ? `Choose a workspace for the ${incomingShare.attachments[0]?.type === "image" ? "image" : "file"} you shared`
        : `Choose a workspace for the ${incomingShare.attachments.length} ${incomingShare.attachments.every((attachment) => attachment.type === "image") ? "images" : "files"} you shared`
    : null;
  const screenTitle = isIPhone
    ? "Choose a Project"
    : incomingShare
      ? "Start a task"
      : "Choose workspace";
  const projectEmptyState = deriveProjectEmptyState(catalogState);
  // Same quiet period as Home: hold "Loading"/"Connecting" back for five seconds.
  const loadingTextVisible = useConnectionStatusVisible(
    projectEmptyState.loading,
    catalogState.networkStatus === "offline",
  );
  const resumedDestinationKeyRef = useRef<string | null>(null);
  const reservedDestinationProject = incomingShare?.destination
    ? (projects.find(
        (project) =>
          project.environmentId === incomingShare.destination?.environmentId &&
          project.id === incomingShare.destination?.projectId,
      ) ?? null)
    : null;

  function openAddProject() {
    if (isIPhone) {
      navigation
        .getParent()
        ?.dispatch(
          StackActions.replace("ProjectSheet", { screen: "NewProject", params: { mode: "new" } }),
        );
      return;
    }
    setAddProjectClosesSheet(false);
    navigation.dispatch(StackActions.push("AddProject"));
  }

  async function selectProject(project: EnvironmentProject): Promise<void> {
    if (incomingShare?.destination && !reservedDestinationProject) {
      try {
        await releaseShareReservation(incomingShare.id, incomingShare.destination);
      } catch (error) {
        Alert.alert(
          "Could not change workspace",
          error instanceof Error
            ? error.message
            : "The shared content reservation could not be updated.",
        );
        return;
      }
    }
    if (isIPhone) {
      setProject(project);
      if (route.params?.returnToDraft && navigation.canGoBack()) navigation.goBack();
      else
        navigation.dispatch(
          StackActions.replace("NewTaskDraft", {
            environmentId: project.environmentId,
            projectId: project.id,
            title: projectSourceLabel(project),
          }),
        );
      return;
    }
    const state = navigation.getState();
    const previousRoute = state?.routes[state.index - 1];
    if (previousRoute?.name === "NewTaskDraft") {
      setProject(project);
      navigation.goBack();
      return;
    }

    navigation.dispatch(
      StackActions.push("NewTaskDraft", {
        environmentId: project.environmentId,
        projectId: project.id,
        title: project.title,
        incomingShareId: incomingShare?.id,
      }),
    );
  }

  useEffect(() => {
    const destination = incomingShare?.destination;
    if (!destination) {
      resumedDestinationKeyRef.current = null;
      return;
    }
    if (!isFocused) {
      // Returning from the reserved draft is a fresh resume attempt. Keeping
      // this latch set would leave every project row disabled with no route.
      resumedDestinationKeyRef.current = null;
      return;
    }
    const destinationKey = `${incomingShare.id}:${destination.environmentId}:${destination.projectId}`;
    if (resumedDestinationKeyRef.current === destinationKey) {
      return;
    }
    if (!reservedDestinationProject) {
      return;
    }
    resumedDestinationKeyRef.current = destinationKey;
    navigation.dispatch(
      StackActions.push("NewTaskDraft", {
        environmentId: reservedDestinationProject.environmentId,
        projectId: reservedDestinationProject.id,
        title: reservedDestinationProject.title,
        incomingShareId: incomingShare.id,
      }),
    );
  }, [incomingShare, isFocused, navigation, reservedDestinationProject]);

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      {Platform.OS === "android" ? (
        <>
          {/* Android renders its own in-screen header instead of the native bar. */}
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <AndroidScreenHeader
            title={screenTitle}
            hideBottomBorder
            subtitle={incomingShareSubtitle}
            onBack={() => navigation.goBack()}
            actions={
              catalogState.hasReadyEnvironment
                ? [
                    {
                      accessibilityLabel: "Add workspace",
                      icon: "plus",
                      onPress: openAddProject,
                    },
                  ]
                : []
            }
          />
        </>
      ) : (
        <>
          <NativeStackScreenOptions
            options={{
              title: screenTitle,
              unstable_headerSubtitle: incomingShareSubtitle ?? undefined,
            }}
          />
          <NativeHeaderToolbar placement="right">
            {layout.usesSplitView ? (
              <NativeHeaderToolbar.Button
                accessibilityLabel="Close new task"
                icon="xmark"
                onPress={() => navigation.goBack()}
                separateBackground
              />
            ) : null}
            {catalogState.hasReadyEnvironment ? (
              <NativeHeaderToolbar.Button icon="plus" onPress={openAddProject} separateBackground />
            ) : null}
          </NativeHeaderToolbar>
        </>
      )}

      <MaterialScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          className="flex-1"
          contentContainerStyle={{
            gap: Platform.OS === "android" ? 8 : 12,
            paddingBottom: Math.max(insets.bottom, 18) + 18,
            paddingHorizontal: Platform.OS === "android" ? 16 : 20,
            paddingTop: Platform.OS === "android" ? 16 : 8,
            ...(Platform.OS === "android" && projectScopes.length === 0
              ? { flexGrow: 1, justifyContent: "center" as const }
              : {}),
          }}
        >
          {projectScopes.length === 0 &&
          projectEmptyState.loading &&
          !loadingTextVisible ? null : projectScopes.length === 0 ? (
            <View
              collapsable={false}
              className={cn(
                "items-center gap-3 px-6 py-8",
                Platform.OS !== "android" && "rounded-[24px] bg-card",
              )}
            >
              {projectEmptyState.loading ? (
                <ActivityIndicator colorClassName="accent-icon-muted" />
              ) : null}
              <Text className="text-center text-lg font-t3-bold text-foreground">
                {projectEmptyState.title}
              </Text>
              <Text className="text-center text-sm leading-normal text-foreground-muted">
                {projectEmptyState.detail}
              </Text>
              {Platform.OS === "android" ? (
                <MaterialButton
                  label={catalogState.hasReadyEnvironment ? "Add new workspace" : "Add environment"}
                  tone="primary"
                  onPress={() =>
                    catalogState.hasReadyEnvironment
                      ? openAddProject()
                      : navigation.navigate("ConnectionsNew")
                  }
                />
              ) : !catalogState.hasReadyEnvironment ? (
                <>
                  <Pressable
                    className="mt-1 rounded-full bg-primary px-4 py-2.5 active:opacity-70"
                    onPress={() => navigation.navigate("ConnectionsNew")}
                  >
                    <Text className="text-sm font-t3-bold text-primary-foreground">
                      Add environment
                    </Text>
                  </Pressable>
                  {!catalogState.hasConnections ? <TryDemoButton /> : null}
                </>
              ) : (
                <Pressable
                  className="mt-1 rounded-full bg-primary px-4 py-2.5 active:opacity-70"
                  onPress={openAddProject}
                >
                  <Text className="text-sm font-t3-bold text-primary-foreground">
                    {isIPhone ? "New Project" : "Add new workspace"}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : (
            <View
              collapsable={false}
              className={
                Platform.OS === "android"
                  ? "overflow-hidden rounded-[28px] bg-card"
                  : "overflow-hidden rounded-[24px] bg-card"
              }
            >
              {projectScopes.map((scope, scopeIndex) => {
                const hasMultipleProjects = scope.projects.length > 1;
                const selectionTarget = getProjectScopeSelectionTarget(
                  scope,
                  selectedEnvironmentId,
                );
                if (Platform.OS === "android") {
                  return (
                    <MaterialListRow
                      key={scope.key}
                      title={scope.title}
                      subtitle={
                        hasMultipleProjects
                          ? `${scope.projects.length} workspaces`
                          : selectionTarget.workspaceRoot
                      }
                      disabled={reservedDestinationProject !== null}
                      onPress={() => void selectProject(selectionTarget)}
                      leading={
                        <ProjectFavicon
                          environmentId={scope.representative.environmentId}
                          faviconPath={scope.representative.faviconPath}
                          projectId={scope.representative.id}
                          assistant={scope.representative.assistant}
                          mark={scope.representative.mark}
                          projectIcon={scope.representative.projectIcon}
                          size={24}
                          projectTitle={scope.representative.title}
                          workspaceRoot={scope.representative.workspaceRoot}
                        />
                      }
                    />
                  );
                }
                return (
                  <View
                    key={scope.key}
                    className={cn(scopeIndex > 0 && "border-t border-border-subtle")}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        isIPhone ? projectSourceLabel(selectionTarget) : scope.title
                      }
                      disabled={reservedDestinationProject !== null}
                      onPress={() => void selectProject(selectionTarget)}
                      className="flex-row items-center gap-3 bg-card px-4 py-3.5"
                    >
                      <View className="h-7 w-7 items-center justify-center">
                        <ProjectMark
                          projectId={selectionTarget.id}
                          assistant={selectionTarget.assistant}
                          mark={selectionTarget.mark}
                          size={20}
                          projectTitle={selectionTarget.title}
                        />
                      </View>
                      <View className="min-w-0 flex-1">
                        <Text className={cn("text-base leading-snug", "font-t3-bold")}>
                          {isIPhone ? projectSourceLabel(selectionTarget) : scope.title}
                        </Text>
                        {!isIPhone && (
                          <Text
                            className="text-xs leading-snug text-foreground-muted"
                            ellipsizeMode="middle"
                            numberOfLines={1}
                          >
                            {hasMultipleProjects
                              ? `${scope.projects.length} workspaces`
                              : selectionTarget.workspaceRoot}
                          </Text>
                        )}
                      </View>
                      <SymbolView
                        name="chevron.right"
                        size={14}
                        tintColorClassName="accent-chevron"
                        type="monochrome"
                      />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
        </ScrollView>
      </MaterialScreenContent>
    </View>
  );
}
