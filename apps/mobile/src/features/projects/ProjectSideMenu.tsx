import { partitionAssistants } from "@t3tools/client-runtime/state/assistants";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { StackActions } from "@react-navigation/native";
import { useMemo } from "react";
import { View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useEnvironmentServerConfig, useProjects, useThreadShells } from "../../state/entities";
import { PhoneSideMenu, PhoneSideMenuRow, type PhoneSideMenuAction } from "../layout/PhoneSideMenu";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { ProjectManagersSection } from "./ProjectManagersSection";
import { projectSideMenuCapabilities } from "./projectPhoneChrome.logic";
import { useProjectActions } from "./useProjectActions";

// Fork-owned. The coordinator's left menu on the iPhone (boards
// Phone-Coordinator-Menu, Clean-Phone-1 to 4): Summary, Memory, Schedules,
// Project settings, then the Project's managers with their workers, and New thread.

export function ProjectSideMenu(props: {
  readonly project: EnvironmentProject;
  readonly open: boolean;
  readonly onClose: () => void;
  /** Opens the New thread sheet for this Project. */
  readonly onNewThread: () => void;
}) {
  const { project } = props;
  const navigation = useAppNavigation();
  const projectActions = useProjectActions();
  const serverConfig = useEnvironmentServerConfig(project.environmentId);
  const { canViewSummary, canSchedule } = projectSideMenuCapabilities(
    serverConfig?.environment.capabilities,
  );
  const projects = useProjects();
  const threads = useThreadShells();
  // Only computed while open: the partition walks every shell.
  const agents = useMemo(() => {
    if (!props.open) return [];
    const scoped = projects.filter((p) => p.environmentId === project.environmentId);
    const scopedThreads = threads.filter((t) => t.environmentId === project.environmentId);
    const entry = partitionAssistants(scoped, scopedThreads, null).assistants.find(
      (candidate) => candidate.project.id === project.id,
    );
    return entry?.agents ?? [];
  }, [project.environmentId, project.id, projects, threads, props.open]);

  const actions = useMemo<PhoneSideMenuAction[]>(
    () => [
      ...(canViewSummary
        ? [
            {
              key: "summary",
              label: "Summary",
              icon: "status" as const,
              onPress: () =>
                navigation.navigate("ProjectStatus", {
                  environmentId: String(project.environmentId),
                  projectId: String(project.id),
                }),
            },
          ]
        : []),
      {
        key: "memory",
        label: "Memory",
        icon: "memory",
        onPress: () => projectActions.openProjectFile(project, "MEMORY.md"),
      },
      ...(canSchedule
        ? [
            {
              key: "schedules",
              label: "Schedules",
              icon: "schedule" as const,
              onPress: () => projectActions.openSchedules(project),
            },
          ]
        : []),
      {
        key: "settings",
        label: "Project settings",
        icon: "settings",
        onPress: () => projectActions.openSettings(project),
      },
    ],
    [canSchedule, canViewSummary, navigation, project, projectActions],
  );

  const openAgent = (thread: EnvironmentThreadShell) => {
    props.onClose();
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: String(thread.environmentId),
        threadId: String(thread.id),
      }),
    );
  };

  return (
    <PhoneSideMenu
      open={props.open}
      onClose={props.onClose}
      title={project.title}
      mark={
        <ProjectFavicon
          environmentId={project.environmentId}
          faviconPath={project.faviconPath}
          fallback="letter"
          projectId={project.id}
          assistant={project.assistant}
          mark={project.mark}
          projectIcon={project.projectIcon}
          projectTitle={project.title}
          size={26}
          workspaceRoot={project.workspaceRoot}
        />
      }
      actions={actions}
    >
      <ProjectManagersSection
        projectKey={scopedProjectKey(project.environmentId, project.id)}
        agents={agents}
        onOpenThread={openAgent}
      />
      {/* With no managers, keep the gap the section title would have left. */}
      <View className={agents.length === 0 ? "pt-6" : undefined}>
        <PhoneSideMenuRow
          label="New thread"
          icon="add"
          muted
          onPress={() => {
            props.onClose();
            props.onNewThread();
          }}
        />
      </View>
    </PhoneSideMenu>
  );
}
