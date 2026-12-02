import {
  type EnvironmentId,
  type ProjectId,
  type ProjectStatus,
  statusKindSince,
  statusKindOf,
} from "@t3tools/contracts";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { formatElapsed } from "../status/projectStatus.logic";
import { StatusRowDetails } from "../status/StatusRowDetails";
import { useOpenThread } from "./useNeedsYouActions";

export function OverviewStatusDisclosure(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly agentTitles?: Readonly<Record<string, string>> | undefined;
  readonly direct: boolean;
  readonly status: ProjectStatus;
  readonly now: number;
  readonly ask?: string | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const openThread = useOpenThread();
  const { status, expanded } = props;
  const isDecision = statusKindOf(status) === "decide";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[status.title, props.ask].filter(Boolean).join(". ")}
        accessibilityHint={expanded ? "Collapses the details" : "Shows the details"}
        accessibilityState={{ expanded }}
        onPress={props.onToggle}
        className={isDecision ? "gap-2.5" : "gap-2"}
      >
        <View className="flex-row items-center gap-2">
          <Text className={cn("flex-1 text-base font-t3-semibold", isDecision && "leading-[22px]")}>
            {status.title}
          </Text>
          <Text className="text-xs tabular-nums text-foreground-muted">
            {formatElapsed(statusKindSince(status), props.now)}
          </Text>
        </View>
        {props.ask ? (
          <Text
            className={cn("text-[15px] text-foreground-secondary", isDecision && "leading-[22px]")}
          >
            {props.ask}
          </Text>
        ) : null}
      </Pressable>
      {expanded ? (
        <StatusRowDetails
          now={props.now}
          source={props}
          status={status}
          onOpenThread={(id) => openThread(props.environmentId, id)}
        />
      ) : null}
    </>
  );
}
