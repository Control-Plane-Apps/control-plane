import { projectSourceLabel } from "@t3tools/contracts";
import type {
  AssistantAskCard,
  AssistantAskTargetView,
} from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectStatus } from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { useMinuteNow } from "../../lib/useMinuteNow";
import { formatElapsed } from "../status/projectStatus.logic";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { briefTimeLabel, type AssistantBrief } from "./assistantScreen.logic";
import { AssistantSectionHeader } from "./NeedsYouList";
import type { NeedsYouActions, NeedsYouItem } from "./useNeedsYouActions";

// Fork-owned. The pieces of the iPhone Assistant screen around its
// conversation: the brief, Needs you and Working on above it, the ask cards
// inside it, and the Needs-you pill above the composer.

/** Needs you shows this many cards before "See all". */
const NEEDS_YOU_PREVIEW_COUNT = 5;

function BriefCard(props: { readonly brief: AssistantBrief }) {
  const [expanded, setExpanded] = useState(true);
  const time = briefTimeLabel(props.brief.createdAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      className="min-h-11 flex-row items-start gap-2 py-1"
      onPress={() => setExpanded((value) => !value)}
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
    >
      <View className="min-w-0 flex-1">
        {expanded ? null : (
          <Text className="text-xs text-foreground-muted">
            {time.length > 0 ? `Brief · ${time}` : "Brief"}
          </Text>
        )}
        <Text className="text-base" numberOfLines={expanded ? undefined : 1}>
          {expanded ? props.brief.text : props.brief.firstLine}
        </Text>
      </View>
      <SymbolView
        name={expanded ? "chevron.up" : "chevron.right"}
        size={14}
        tintColorClassName="accent-icon-subtle"
        type="monochrome"
        weight="semibold"
      />
    </Pressable>
  );
}

function WorkingOnList(props: { readonly statuses: ReadonlyArray<ProjectStatus> }) {
  return (
    <View className="gap-3">
      {props.statuses.map((status) => (
        <View key={status.id} className="flex-row items-start gap-2.5">
          <View className="mt-2 size-2 rounded-full bg-info-accent" />
          <View className="min-w-0 flex-1">
            <Text className="text-base font-semibold">{status.title}</Text>
            <Text className="text-base text-foreground-secondary">{status.summary}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

/**
 * Above the conversation: the morning brief, what needs the user across every
 * Project, and what the Assistant itself is working on. Renders nothing when
 * all three are empty.
 */
export function AssistantOverview(props: {
  readonly brief: AssistantBrief | null;
  readonly needsYou: ReadonlyArray<NeedsYouItem>;
  readonly workingOn: ReadonlyArray<ProjectStatus>;
  readonly actions: NeedsYouActions;
  readonly onSeeAllNeedsYou: () => void;
}) {
  const now = useMinuteNow();
  if (props.brief === null && props.needsYou.length === 0 && props.workingOn.length === 0) {
    return null;
  }
  const preview = props.needsYou.slice(0, NEEDS_YOU_PREVIEW_COUNT);
  return (
    <View className="gap-3 pb-4">
      {props.brief !== null ? <BriefCard brief={props.brief} /> : null}
      {props.needsYou.length > 0 ? (
        <View>
          <AssistantSectionHeader
            label="Needs you"
            count={props.needsYou.length}
            action={{ label: "See all", onPress: props.onSeeAllNeedsYou }}
          />
          <View className="gap-3">
            {preview.map((item) => (
              <Pressable
                key={`${item.environmentId}:${item.projectId}:${item.status.id}`}
                accessibilityRole="button"
                accessibilityLabel={`${item.status.title}, ${projectSourceLabel(item.project)}, open for ${formatElapsed(item.status.decision.openedAt, now)}`}
                accessibilityHint={
                  item.direct ? "Opens the Project coordinator" : "Opens Needs you"
                }
                onPress={() => (item.direct ? props.actions.open(item) : props.onSeeAllNeedsYou())}
                className="flex-row items-start gap-2.5"
                style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
              >
                <ProjectFavicon
                  environmentId={item.project.environmentId}
                  projectId={item.project.id}
                  projectIcon={item.project.projectIcon}
                  faviconPath={item.project.faviconPath}
                  workspaceRoot={item.project.workspaceRoot}
                  projectTitle={item.project.title}
                  assistant={item.project.assistant}
                  mark={item.project.mark}
                  size={22}
                />
                <Text className="flex-1 text-base">
                  <Text className="font-semibold">{item.status.title}: </Text>
                  {item.status.summary}
                </Text>
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {formatElapsed(item.status.decision.openedAt, now)}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {props.workingOn.length > 0 ? (
        <View className={props.needsYou.length > 0 ? "mt-[18px]" : undefined}>
          <AssistantSectionHeader label="Working on" count={props.workingOn.length} />
          <WorkingOnList statuses={props.workingOn} />
        </View>
      ) : null}
    </View>
  );
}

function AskTargetIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly target: AssistantAskTargetView;
  readonly projectsById: ReadonlyMap<string, EnvironmentProject>;
  readonly size: number;
}) {
  const project = props.projectsById.get(props.target.projectId);
  return (
    <ProjectFavicon
      environmentId={props.environmentId}
      faviconPath={project?.faviconPath ?? null}
      fallback="letter"
      projectId={props.target.projectId}
      assistant={project?.assistant}
      mark={project?.mark}
      projectIcon={project?.projectIcon ?? null}
      projectTitle={props.target.title}
      size={props.size}
      workspaceRoot={project?.workspaceRoot ?? null}
    />
  );
}

interface AskCardProps {
  readonly environmentId: EnvironmentId;
  readonly projectsById: ReadonlyMap<string, EnvironmentProject>;
  readonly renderMarkdown: (markdown: string) => ReactNode;
}

function AskCard({
  card,
  environmentId,
  projectsById,
  renderMarkdown,
}: AskCardProps & {
  readonly card: AssistantAskCard;
}) {
  const [expanded, setExpanded] = useState(false);
  const count = card.targets.length;
  const single = count === 1 ? card.targets[0] : undefined;
  const who = single
    ? projectSourceLabel(projectsById.get(single.projectId) ?? single)
    : `${count} coordinators`;
  const status =
    count > 0 && card.answeredCount === 0 ? "Waiting" : `${card.answeredCount} answered`;
  return (
    <View className="mt-2.5 rounded-xl bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Asked ${who}: ${card.title}. ${status}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        className="min-h-11 justify-center px-3 py-2"
        style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
      >
        <View className="flex-row items-center gap-2">
          {single && (
            <AskTargetIcon
              environmentId={environmentId}
              projectsById={projectsById}
              target={single}
              size={16}
            />
          )}
          <Text className="min-w-0 flex-1 text-[15px]" numberOfLines={1}>
            Asked {who}
          </Text>
          <Text className="text-[13px] text-foreground-muted">{status}</Text>
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
            weight="semibold"
          />
        </View>
        {!expanded && (
          <Text className="mt-1 text-base text-foreground-secondary" numberOfLines={1}>
            {card.title}
          </Text>
        )}
      </Pressable>
      {expanded && (
        <View className="gap-2 px-3 pb-3">
          {renderMarkdown(card.question || card.title)}
          {card.targets.map((target) => (
            <View key={target.coordinatorThreadId} className="gap-1">
              {!single && (
                <View className="flex-row items-center gap-2">
                  <AskTargetIcon
                    environmentId={environmentId}
                    projectsById={projectsById}
                    target={target}
                    size={14}
                  />
                  <Text
                    className="min-w-0 flex-1 text-sm text-foreground-secondary"
                    numberOfLines={1}
                  >
                    {projectSourceLabel(projectsById.get(target.projectId) ?? target)}
                  </Text>
                  {!target.answer && (
                    <Text className="text-[13px] text-foreground-muted">Waiting</Text>
                  )}
                </View>
              )}
              {target.answer && renderMarkdown(target.answer.text)}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

export function AssistantAskCards({
  cards,
  ...props
}: AskCardProps & {
  readonly cards: ReadonlyArray<AssistantAskCard>;
}) {
  return (
    <View className="pb-2">
      {cards.map((card) => (
        <AskCard key={card.askId} card={card} {...props} />
      ))}
    </View>
  );
}
