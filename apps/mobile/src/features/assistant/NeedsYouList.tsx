import { projectSourceLabel } from "@t3tools/contracts";
import { useState } from "react";
import { sentNeedsYouKey } from "./useMobileNeedsYou";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/AppText";
import { FoundationCard } from "../../components/FoundationSurfaces";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { mobileRadii } from "../../lib/mobileFoundations";
import { needsYouAnswerLabel } from "./assistantScreen.logic";
import { type NeedsYouActions, type NeedsYouItem } from "./useNeedsYouActions";

const pressedOpacity = ({ pressed }: { readonly pressed: boolean }) => ({
  opacity: pressed ? 0.65 : 1,
});

export function AssistantSectionHeader(props: {
  readonly label: string;
  readonly count: number;
  readonly action?: { readonly label: string; readonly onPress: () => void };
}) {
  return (
    <View className="min-h-11 flex-row items-center gap-2">
      <Text className="text-base font-t3-medium">{props.label}</Text>
      <Text className="text-sm tabular-nums text-foreground-muted">{props.count}</Text>
      <View className="flex-1" />
      {props.action ? (
        <Pressable
          accessibilityRole="button"
          className="min-h-11 justify-center px-2"
          onPress={props.action.onPress}
          style={pressedOpacity}
        >
          <Text className="text-sm font-t3-medium text-foreground-secondary">
            {props.action.label}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function NeedsYouCard(props: {
  readonly item: NeedsYouItem;
  readonly sent: boolean;
  readonly actions: NeedsYouActions;
}) {
  const { item, actions, sent } = props;
  const [reply, setReply] = useState<string | null>(null);
  const disabled = sent || item.stale;
  const { project, status } = item;
  const label = needsYouAnswerLabel(status.decision);
  return (
    <FoundationCard className="gap-2.5" style={{ borderRadius: mobileRadii.bubble }}>
      <Pressable
        disabled={!item.direct}
        accessibilityLabel={`Open ${status.title} in ${projectSourceLabel(project)}`}
        accessibilityRole="button"
        className="flex-row items-center gap-2 self-start"
        hitSlop={6}
        onPress={() => actions.open(item)}
        style={pressedOpacity}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          faviconPath={project.faviconPath}
          projectId={project.id}
          assistant={project.assistant}
          mark={project.mark}
          projectIcon={project.projectIcon}
          projectTitle={project.title}
          size={16}
          workspaceRoot={project.workspaceRoot}
        />
        <Text className="shrink text-xs text-foreground-muted">{projectSourceLabel(project)}</Text>
        {item.direct ? (
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
        ) : (
          <Text className="text-xs text-foreground-muted">{item.machineLabel}</Text>
        )}
      </Pressable>
      <Text className="text-base leading-[22px] font-t3-semibold">{status.title}</Text>
      <Text className="text-[15px] leading-[22px] text-foreground-secondary">
        {status.decision.question}
      </Text>
      <View className="mt-0.5 flex-row flex-wrap items-center gap-1.5">
        <Pressable
          accessibilityLabel={
            sent ? `You answered ${status.title}` : `${label}, the recommended answer`
          }
          accessibilityRole="button"
          accessibilityState={{ disabled }}
          className={
            disabled
              ? "max-w-full min-h-[38px] justify-center rounded-full bg-subtle-strong px-4 py-1.5"
              : "max-w-full min-h-[38px] justify-center rounded-full bg-primary px-4 py-1.5"
          }
          disabled={disabled}
          hitSlop={{ top: 3, bottom: 3 }}
          onPress={() => actions.answer(item, label)}
          style={pressedOpacity}
        >
          <Text
            className={
              disabled
                ? "text-[14.5px] font-t3-medium text-foreground-muted"
                : "text-[14.5px] font-t3-medium text-primary-foreground"
            }
          >
            {sent ? "You answered" : label}
          </Text>
        </Pressable>
        <Pressable
          accessibilityLabel={`Reply to ${status.title}`}
          accessibilityRole="button"
          className="min-h-[38px] justify-center px-4"
          hitSlop={{ top: 3, bottom: 3 }}
          disabled={item.stale}
          onPress={() => (item.direct ? actions.reply(item) : setReply(""))}
          style={pressedOpacity}
        >
          <Text className="text-[14.5px] font-t3-medium text-foreground-secondary">Reply</Text>
        </Pressable>
      </View>
      {reply !== null && !sent && !item.stale ? (
        <View className="gap-2">
          <AppTextInput
            accessibilityLabel="Reply"
            autoFocus
            multiline
            value={reply}
            onChangeText={setReply}
          />
          <Pressable
            accessibilityRole="button"
            disabled={!reply.trim()}
            onPress={() => actions.answer(item, reply.trim())}
            className="min-h-11 justify-center"
          >
            <Text>Send reply</Text>
          </Pressable>
        </View>
      ) : null}
    </FoundationCard>
  );
}

export function NeedsYouList(props: {
  readonly items: ReadonlyArray<NeedsYouItem>;
  readonly sentKeys: ReadonlySet<string>;
  readonly actions: NeedsYouActions;
}) {
  return (
    <View className="gap-3">
      {props.items.map((item) => (
        <NeedsYouCard
          key={`${item.project.environmentId}:${item.project.id}:${item.status.id}`}
          item={item}
          sent={props.sentKeys.has(sentNeedsYouKey(item))}
          actions={props.actions}
        />
      ))}
    </View>
  );
}
