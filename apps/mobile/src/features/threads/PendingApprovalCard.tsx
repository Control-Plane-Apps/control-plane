import type {
  ApprovalRequestId,
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts";
import { View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { MaterialButton } from "../../components/MaterialButton";
import type { PendingApproval } from "../../lib/threadActivity";

export interface PendingApprovalCardProps {
  readonly approval: PendingApproval;
  readonly embedded?: boolean;
  readonly respondingApprovalId: ApprovalRequestId | null;
  readonly onRespond: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "accept", label: "Approve" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Allow for this session" },
];

const headings = {
  command: "Run this command?",
  "file-read": "Allow this file read?",
  "file-change": "Allow this file change?",
  "mcp-elicitation": "Allow this request?",
} as const;

export function PendingApprovalCard({
  approval,
  embedded,
  respondingApprovalId,
  onRespond,
}: PendingApprovalCardProps) {
  const options = approval.options ?? DEFAULT_APPROVAL_OPTIONS;
  const warning = options.find((option) => option.warning)?.warning;
  const extraOptions = options.filter(
    (option) => option.decision === "acceptForSession" || option.decision === "acceptAlways",
  );
  const busy = respondingApprovalId === approval.requestId;
  return (
    <View
      className={
        embedded
          ? "mb-2.5 gap-3 border-b border-border p-4"
          : "gap-3 rounded-[26px] border border-border bg-composer-surface p-4"
      }
    >
      <Text className="font-t3-medium text-[15.5px] text-foreground">
        {approval.appName ? `${approval.appName}: ` : ""}
        {headings[approval.requestKind]}
      </Text>
      {approval.detail ? (
        <View className="rounded-[10px] bg-card-alt px-3 py-2.5">
          <Text
            selectable
            className={approval.requestKind === "command" ? "font-mono text-[13px]" : "text-sm"}
          >
            {approval.detail}
          </Text>
        </View>
      ) : null}
      {warning ? <Text className="text-sm text-warning-foreground">{warning}</Text> : null}
      <View className="flex-row flex-wrap items-center gap-1.5">
        {options
          .filter((option) => !extraOptions.includes(option))
          .map((option) => (
            <MaterialButton
              key={option.decision}
              label={option.label}
              tone={option.decision === "accept" ? "primary" : "text"}
              disabled={busy}
              onPress={() => void onRespond(approval.requestId, option.decision)}
            />
          ))}
        {extraOptions.length > 0 ? (
          <View className="ml-auto">
            <ControlPillMenu
              accessibilityRole="button"
              accessibilityLabel="More approval options"
              actions={extraOptions.map((option) => ({
                id: option.decision,
                title: option.label,
                attributes: { disabled: busy },
              }))}
              onPressAction={({ nativeEvent }) => {
                const choice = extraOptions.find((option) => option.decision === nativeEvent.event);
                if (choice && !busy) void onRespond(approval.requestId, choice.decision);
              }}
            >
              <View className="size-11 items-center justify-center">
                <SymbolView name="ellipsis" size={18} tintColorClassName="accent-icon-muted" />
              </View>
            </ControlPillMenu>
          </View>
        ) : null}
      </View>
    </View>
  );
}
