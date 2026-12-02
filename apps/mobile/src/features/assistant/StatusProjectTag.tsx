import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { ProjectMark } from "../../components/ProjectMark";

export function StatusProjectTag(props: {
  projectId: string;
  title: string;
  mark?: string | null | undefined;
  onPress?: (() => void) | undefined;
  accessibilityLabel?: string | undefined;
}) {
  const content = (
    <>
      <ProjectMark
        projectId={props.projectId}
        projectTitle={props.title}
        mark={props.mark}
        size={16}
      />
      <Text className="shrink text-xs text-foreground-muted">{props.title}</Text>
      {props.onPress ? (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
      ) : null}
    </>
  );
  const className = "flex-row items-center gap-1.5 self-start";
  return props.onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      className={className}
      hitSlop={6}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      {content}
    </Pressable>
  ) : (
    <View className={className}>{content}</View>
  );
}
