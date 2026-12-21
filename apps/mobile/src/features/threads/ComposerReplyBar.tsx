import { groupedReplyLabel, isPulseReply } from "@t3tools/client-runtime/state/coordinatorPulse";
import { useIsFocused } from "@react-navigation/native";
import {
  composerReplyLabel,
  statusReplyDisplayTitle,
  type ProjectStatus,
  type QuietAnswerReceipt,
  type EnvironmentId,
} from "@t3tools/contracts";
import { createContext, use, useCallback, useMemo, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { AppGlyph } from "../../components/AppSymbolGlyph";
import { useThreadShells } from "../../state/entities";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { clearReplyContext, type ReplyContext } from "./replyContextStore";

type StatusSource = {
  readonly title: string;
  readonly revision?: number | undefined;
  readonly statusId?: string;
};

const ReplyTitleContext = createContext<(status?: StatusSource | null) => string>(
  (status) => status?.title ?? "",
);

export function ReplyTitleProvider(props: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly statuses?: readonly ProjectStatus[];
  readonly receipts?: readonly QuietAnswerReceipt[] | undefined;
  readonly children: ReactNode;
}) {
  const threads = useThreadShells();
  const resolveTitle = useMemo(() => {
    const titles = new Map(
      threads.filter((t) => t.environmentId === props.environmentId).map((t) => [t.id, t.title]),
    );
    const statuses = new Map(props.statuses?.map((s) => [s.id, s]));
    return (source?: StatusSource | null) => {
      const question =
        source?.statusId && source.revision !== undefined
          ? props.receipts?.find(
              (r) => r.statusId === source.statusId && Date.parse(r.version) === source.revision,
            )?.question
          : undefined;
      if (question) return question;
      return source
        ? statusReplyDisplayTitle(
            source.title,
            source.statusId ? statuses.get(source.statusId) : undefined,
            (id) => titles.get(id) ?? null,
          )
        : props.threadTitle;
    };
  }, [props.receipts, props.environmentId, props.statuses, props.threadTitle, threads]);
  return (
    <ReplyTitleContext.Provider value={resolveTitle}>{props.children}</ReplyTitleContext.Provider>
  );
}

export function useReplyTitle(status?: StatusSource | null) {
  return use(ReplyTitleContext)(status);
}

const NO_COMMANDS = [] as const;

export function ComposerReplyBar(props: {
  threadKey: string;
  reply: ReplyContext;
  empty: boolean;
}) {
  const { threadKey, reply, empty } = props;
  const focused = useIsFocused();
  const clear = useCallback(() => clearReplyContext(threadKey), [threadKey]);
  useHardwareKeyboardCommand(focused && empty ? "paletteDismiss" : NO_COMMANDS, clear);
  const title = useReplyTitle(reply.kind === "status" ? reply.tag : null);
  const label =
    (reply.kind === "quote" ? groupedReplyLabel(reply.quote) : undefined) ??
    composerReplyLabel(
      reply.kind === "quote" && isPulseReply(reply.quote)
        ? reply.quote.text
        : reply.kind === "status" && reply.tag.asking
          ? reply.tag.title
          : title,
      reply.kind === "status" ? "Coordinator" : reply.quote.displayLabel,
    );
  return (
    <ReplyBar
      label={label}
      asking={reply.kind === "status" && !!reply.tag.asking}
      onClear={clear}
      empty={empty}
    />
  );
}

export function ReplyBar({
  label,
  onClear,
  empty,
  asking = false,
}: {
  label: string;
  asking?: boolean;
  onClear: () => void;
  empty: boolean;
}) {
  return (
    <View
      className="h-11 flex-row items-center gap-2 border-b border-border bg-secondary pl-3"
      onAccessibilityEscape={empty ? onClear : undefined}
    >
      <AppGlyph name="reply" size={16} colorClassName="accent-icon-muted" />
      <Text className="min-w-0 flex-1 text-[13px] text-foreground-muted" numberOfLines={1}>
        {asking ? "Asking about" : "Replying to"}{" "}
        <Text className="font-t3-medium text-foreground">{label}</Text>
      </Text>
      <Pressable
        testID="clear-composer-reply"
        accessibilityRole="button"
        accessibilityLabel="Clear reply"
        className="size-11 items-center justify-center"
        onPress={onClear}
      >
        <AppGlyph name="close" size={16} colorClassName="accent-icon-muted" />
      </Pressable>
    </View>
  );
}
