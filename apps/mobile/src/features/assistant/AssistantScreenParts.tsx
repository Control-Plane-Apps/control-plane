import { projectSourceLabel } from "@t3tools/contracts";
import type {
  AssistantAskCard,
  AssistantAskTargetView,
} from "@t3tools/client-runtime/state/assistant-home";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectStatus } from "@t3tools/contracts";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { PillButton, RaisedCard } from "../../components/FoundationSurfaces";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { briefTimeLabel, type AssistantBrief } from "./assistantScreen.logic";
import { AssistantSectionHeader } from "./NeedsYouList";

// Fork-owned. The pieces of the iPhone Assistant screen around its
// conversation: the brief, Needs you and Working on above it, the ask cards
// inside it, and the Needs-you pill above the composer.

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
  readonly children: ReactNode;
  readonly workingOn: ReadonlyArray<ProjectStatus>;
}) {
  return (
    <View className="gap-3 pb-4">
      {props.children}
      {props.brief ? <BriefCard brief={props.brief} /> : null}
      {props.workingOn.length ? (
        <View>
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
    <View className="mt-2.5">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Asked ${who}: ${card.title}. ${status}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
        className="min-h-6 flex-row items-center gap-2 self-start"
        hitSlop={10}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        {single && (
          <AskTargetIcon
            environmentId={environmentId}
            projectsById={projectsById}
            target={single}
            size={18}
          />
        )}
        <Text className="shrink text-[16px] leading-[22px] text-foreground-muted" numberOfLines={1}>
          Asked {who} · {status}
        </Text>
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={14}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
          weight="semibold"
        />
      </Pressable>
      {expanded && (
        <View className="gap-2 pt-2">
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

export interface AssistantTodayRow {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly age: string;
  readonly icon: ReactNode;
  readonly onPress: () => void;
}

function TodayRow({ row, last }: { readonly row: AssistantTodayRow; readonly last: boolean }) {
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[row.title, row.detail, row.age].filter(Boolean).join(", ")}
        onPress={row.onPress}
        className="flex-row items-start gap-3.5 py-3.5 pl-4 pr-[18px]"
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <View className="size-[26px] items-center justify-center">{row.icon}</View>
        <View className="min-w-0 flex-1">
          <View className="flex-row gap-2">
            <Text className="min-w-0 flex-1 text-[17px] leading-[23px]" numberOfLines={1}>
              {row.title}
            </Text>
            {row.age.length > 0 ? (
              <Text className="text-[15px] leading-[23px] text-foreground-muted tabular-nums">
                {row.age}
              </Text>
            ) : null}
          </View>
          {row.detail.length > 0 ? (
            <Text className="text-[15px] leading-5 text-foreground-muted" numberOfLines={2}>
              {row.detail}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {last ? null : <View className="ml-14 h-px bg-border-subtle" />}
    </>
  );
}

/**
 * The iPhone Assistant before today's conversation starts (boards Main and
 * Dark-Assistant): a greeting and one card of what needs the user, each row
 * opening where it can be answered. Shows the greeting alone when nothing waits.
 */
export function AssistantToday(props: {
  readonly greeting: string;
  readonly rows: ReadonlyArray<AssistantTodayRow>;
  /** Under the greeting: Make decisions (board Phone-Assistant-Decide). */
  readonly action?: ReactNode;
}) {
  return (
    <View className="gap-6 pt-10 pb-6">
      <View className="items-center">
        <Text accessibilityRole="header" className="text-center text-[20px] leading-7">
          {props.greeting}
        </Text>
        {props.rows.length > 0 ? (
          <Text className="text-center text-[20px] leading-7 text-foreground-secondary">
            Here’s what needs you today
          </Text>
        ) : null}
      </View>
      {props.action ? <View className="flex-row justify-center">{props.action}</View> : null}
      {props.rows.length > 0 ? (
        <RaisedCard>
          {props.rows.map((row, index) => (
            <TodayRow key={row.key} row={row} last={index === props.rows.length - 1} />
          ))}
        </RaisedCard>
      ) : null}
    </View>
  );
}

/** "Show earlier chats": a small capsule centered above today's conversation. */
export function ShowEarlierChatsButton(props: { readonly onPress: () => void }) {
  return (
    <View className="items-center pb-2">
      <PillButton
        variant="raised"
        label="Show earlier chats"
        onPress={props.onPress}
        className="pl-3 pr-4"
        icon={
          <SymbolView
            name="chevron.up"
            size={14}
            tintColorClassName="accent-foreground"
            type="monochrome"
            weight="semibold"
          />
        }
      />
    </View>
  );
}
