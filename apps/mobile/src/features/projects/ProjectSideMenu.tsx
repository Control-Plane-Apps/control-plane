import { partitionAssistants } from "@t3tools/client-runtime/state/assistants";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { StackActions } from "@react-navigation/native";
import { useMemo } from "react";

import { StatusDot } from "../../components/FoundationSurfaces";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useEnvironmentServerConfig, useProjects, useThreadShells } from "../../state/entities";
import {
  PhoneSideMenu,
  PhoneSideMenuItem,
  PhoneSideMenuRow,
  PhoneSideMenuSection,
  type PhoneSideMenuAction,
} from "../layout/PhoneSideMenu";
import { useThreadStatusDot } from "../threads/thread-status-dot";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { useProjectActions } from "./useProjectActions";

// Fork-owned. The coordinator's left menu on the iPhone (board
// Phone-Coordinator-Menu): Summary, Memory, Schedules, Project settings, then
// the Project's agents with a working or finished dot, and New thread.

function AgentRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly onPress: (thread: EnvironmentThreadShell) => void;
}) {
  const dot = useThreadStatusDot(props.thread);
  const state =
    dot.label === "Working" || dot.label === "Monitoring"
      ? "Working"
      : dot.unread
        ? "Finished"
        : null;
  return (
    <PhoneSideMenuItem
      label={props.thread.title}
      accessibilityLabel={state ? `${props.thread.title}, ${state}` : props.thread.title}
      trailing={
        state === "Working" ? (
          <StatusDot size={8} />
        ) : state === "Finished" ? (
          <StatusDot state="done" size={8} />
        ) : null
      }
      onPress={() => props.onPress(props.thread)}
    />
  );
}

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
  const canSchedule = serverConfig?.environment.capabilities.projectSchedules !== undefined;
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
      {
        key: "summary",
        label: "Summary",
        icon: "status",
        onPress: () =>
          navigation.navigate("ProjectStatus", {
            environmentId: String(project.environmentId),
            projectId: String(project.id),
          }),
      },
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
    [canSchedule, navigation, project, projectActions],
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
      <PhoneSideMenuSection title="Agents">
        {agents.map((thread) => (
          <AgentRow key={thread.id} thread={thread} onPress={openAgent} />
        ))}
        <PhoneSideMenuRow
          label="New thread"
          icon="add"
          muted
          onPress={() => {
            props.onClose();
            props.onNewThread();
          }}
        />
      </PhoneSideMenuSection>
    </PhoneSideMenu>
  );
}
