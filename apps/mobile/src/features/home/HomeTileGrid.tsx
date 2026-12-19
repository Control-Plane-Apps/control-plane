import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { todayTasks } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppGlyph, type AppGlyphName } from "../../components/AppSymbolGlyph";
import { RaisedCard, StatusDot } from "../../components/FoundationSurfaces";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { cn } from "../../lib/cn";
import { useThreadVisitMap } from "../../state/thread-visits";
import { buildProjectRowMenu, isProjectRowMenuAction } from "../projects/projectMenus";
import { runProjectMenuAction, useProjectActions } from "../projects/useProjectActions";
import { useOpenNewProject } from "../projects/useOpenNewProject";
import { UsageAccountsSheet } from "../claude-plans/AccountsSheet";
import { useMobileTaskStore, useTaskToday } from "../tasks/useMobileTasks";
import { useAppNavigation } from "../threads/sidebar-navigation-shell";
import { buildHomeProjectTiles, type HomeProjectTile } from "./homeTiles";
import { useProjectThreadPartition } from "./useProjectThreadPartition";

// Fork-owned. The iPhone's Main screen (boards Phone-Main-Tiles and
// Dark-Main-Tiles): two columns of rounded tiles, Tasks and Accounts first,
// then one per Project, then New Project. A tile opens its destination; a
// long-press on a Project opens the Project menu.

const TILE_STYLE = {
  height: 118,
  paddingTop: 18,
  paddingHorizontal: 18,
  paddingBottom: 16,
} as const;
const MENU_STYLE = { flex: 1, minWidth: 0 } as const;
const MENU_WITH_SCHEDULES = buildProjectRowMenu(true);
const MENU_WITHOUT_SCHEDULES = buildProjectRowMenu(false);

function Tile(props: {
  readonly title: string;
  readonly accessibilityLabel?: string;
  readonly muted?: boolean;
  readonly icon: ReactNode;
  readonly trailing?: ReactNode;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      onPress={props.onPress}
      className="flex-1"
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
    >
      <RaisedCard className="justify-between" style={TILE_STYLE}>
        <Text
          className={cn(
            "text-[17px] leading-[22px]",
            props.muted ? "text-foreground-muted" : "text-foreground",
          )}
          numberOfLines={1}
        >
          {props.title}
        </Text>
        <View className="h-8 flex-row items-center gap-2">
          {props.icon}
          <View className="flex-1" />
          {props.trailing}
        </View>
      </RaisedCard>
    </Pressable>
  );
}

function TileGlyph(props: {
  readonly name: AppGlyphName;
  readonly muted?: boolean;
  readonly strokeWidth?: number;
}) {
  return (
    <AppGlyph
      name={props.name}
      size={props.muted ? 24 : 26}
      {...(props.strokeWidth === undefined ? {} : { strokeWidth: props.strokeWidth })}
      colorClassName={props.muted ? "accent-foreground-muted" : "accent-foreground-secondary"}
    />
  );
}

function TileCount({ count }: { readonly count: number }) {
  return (
    <Text className="text-[15px] leading-5 text-foreground-secondary tabular-nums">{count}</Text>
  );
}

function ProjectTile(props: {
  readonly tile: HomeProjectTile;
  readonly canSchedule: boolean;
  readonly onOpen: (project: EnvironmentProject) => void;
  readonly onNewAgent: (project: EnvironmentProject) => void;
}) {
  const { tile } = props;
  const { project } = tile;
  const projectActions = useProjectActions();
  const state = [
    project.title,
    tile.working ? "Working" : null,
    tile.running > 0 ? `${tile.running} running` : null,
    tile.finished ? "Finished" : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <ControlPillMenu
      actions={props.canSchedule ? MENU_WITH_SCHEDULES : MENU_WITHOUT_SCHEDULES}
      onPressAction={({ nativeEvent }) => {
        if (!isProjectRowMenuAction(nativeEvent.event)) return;
        if (nativeEvent.event === "new-agent") props.onNewAgent(project);
        else void runProjectMenuAction(projectActions, project, nativeEvent.event);
      }}
      shouldOpenOnLongPress
      style={MENU_STYLE}
    >
      <Tile
        title={project.title}
        accessibilityLabel={state}
        onPress={() => props.onOpen(project)}
        icon={
          <ProjectFavicon
            environmentId={project.environmentId}
            faviconPath={project.faviconPath}
            fallback="letter"
            projectId={project.id}
            assistant={project.assistant}
            mark={project.mark}
            projectIcon={project.projectIcon}
            projectTitle={project.title}
            size={32}
            workspaceRoot={project.workspaceRoot}
          />
        }
        trailing={
          <>
            {tile.working ? <StatusDot size={8} /> : null}
            {tile.finished ? <StatusDot state="done" size={8} /> : null}
            {tile.running > 0 ? <TileCount count={tile.running} /> : null}
          </>
        }
      />
    </ControlPillMenu>
  );
}

export function HomeTileGrid(props: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Environment filter from the More menu; null shows every environment. */
  readonly environmentId: EnvironmentId | null;
  /** Environments whose server stores schedules. */
  readonly scheduleEnvironmentIds: ReadonlySet<EnvironmentId>;
  /** False hides New Project (no environment supports Projects). */
  readonly canCreateProject: boolean;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onOpenProject: (project: EnvironmentProject) => void;
  readonly onNewAgent: (project: EnvironmentProject) => void;
}) {
  const navigation = useAppNavigation();
  const { openNewProject } = useOpenNewProject();
  const { tasks } = useMobileTaskStore();
  const today = useTaskToday();
  const todayCount = todayTasks(tasks, today).length;
  const partition = useProjectThreadPartition(props.projects, props.threads);
  const lastVisitedAtById = useThreadVisitMap();
  // Phone-Accounts: the Accounts tile opens the Accounts sheet in place.
  const [accountsOpen, setAccountsOpen] = useState(false);
  const projectTiles = useMemo(
    () =>
      buildHomeProjectTiles(
        props.environmentId === null
          ? partition.assistants
          : partition.assistants.filter(
              (entry) => entry.project.environmentId === props.environmentId,
            ),
        lastVisitedAtById,
      ),
    [lastVisitedAtById, partition.assistants, props.environmentId],
  );

  const tiles: ReactElement[] = [
    <Tile
      key="tasks"
      title="Tasks"
      accessibilityLabel={todayCount > 0 ? `Tasks, ${todayCount} today` : "Tasks"}
      onPress={() => navigation.navigate("PlanTasks", { view: "today" })}
      icon={<TileGlyph name="tasks" />}
      trailing={todayCount > 0 ? <TileCount count={todayCount} /> : null}
    />,
    <Tile
      key="accounts"
      title="Accounts"
      onPress={() => setAccountsOpen(true)}
      icon={<TileGlyph name="accounts" strokeWidth={1.2} />}
    />,
    ...projectTiles.map((tile) => (
      <ProjectTile
        key={tile.key}
        tile={tile}
        canSchedule={props.scheduleEnvironmentIds.has(tile.project.environmentId)}
        onOpen={props.onOpenProject}
        onNewAgent={props.onNewAgent}
      />
    )),
    ...(props.canCreateProject
      ? [
          <Tile
            key="new-project"
            title="New Project"
            muted
            onPress={() => openNewProject(props.environmentId)}
            icon={<TileGlyph name="add" muted />}
          />,
        ]
      : []),
  ];
  const rows: { key: string; tiles: ReactElement[] }[] = [];
  for (let index = 0; index < tiles.length; index += 2) {
    const pair = tiles.slice(index, index + 2);
    rows.push({ key: String(pair[0]?.key), tiles: pair });
  }

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingTop: props.topInset,
        paddingBottom: props.bottomInset,
        paddingHorizontal: 20,
        gap: 14,
      }}
    >
      {rows.map((row) => (
        <View key={row.key} className="flex-row gap-3.5">
          {row.tiles}
          {row.tiles.length === 1 ? <View className="flex-1" /> : null}
        </View>
      ))}
      {accountsOpen ? <UsageAccountsSheet onClose={() => setAccountsOpen(false)} /> : null}
    </ScrollView>
  );
}
