import { View } from "react-native";
import { formatResourcePercent } from "@t3tools/shared/fleetResources";
import { AppText as Text } from "../../components/AppText";
import type { machineRow } from "./machineRows";

function Meter({
  value,
  warning = false,
}: {
  readonly value: number | null;
  readonly warning?: boolean;
}) {
  return (
    <View className="flex-1 gap-1.5">
      <Text
        className={`text-sm leading-[18px] tabular-nums ${warning ? "text-warning-foreground" : "text-foreground"}`}
      >
        {formatResourcePercent(value)}
      </Text>
      {value !== null && (
        <View className="h-1 rounded-full bg-subtle-strong">
          <View
            className={`h-full rounded-full ${warning ? "bg-warning-foreground" : "bg-foreground-muted"}`}
            style={{ width: `${value}%` }}
          />
        </View>
      )}
    </View>
  );
}

export function MachinesTable({
  rows,
}: {
  readonly rows: readonly ReturnType<typeof machineRow>[];
}) {
  return (
    <View className="gap-[18px]">
      <View className="flex-row gap-[4%]">
        <Text className="w-[32%] text-sm leading-4 text-foreground-muted">Machines</Text>
        <Text className="flex-1 text-sm leading-4 text-foreground-muted">CPU</Text>
        <Text
          adjustsFontSizeToFit
          numberOfLines={1}
          className="flex-1 text-sm leading-4 text-foreground-muted"
        >
          Memory
        </Text>
        <Text
          adjustsFontSizeToFit
          numberOfLines={1}
          className="w-[62px] text-right text-sm leading-4 text-foreground-muted"
        >
          Disk free
        </Text>
      </View>
      {rows.map((row) => (
        <View key={row.id} accessible accessibilityLabel={row.accessibilityLabel} className="gap-1">
          <View className="flex-row gap-[4%]">
            <View className="w-[32%] gap-0.5">
              <Text
                className={`text-base leading-5 font-t3-medium ${row.unavailable ? "text-foreground-muted" : "text-foreground"}`}
              >
                {row.label}
              </Text>
              <Text
                className={`text-[13px] leading-4 ${row.waiting ? "text-warning-foreground" : "text-foreground-muted"}`}
              >
                {row.detail}
              </Text>
            </View>
            {!row.unavailable && (
              <>
                <Meter value={row.cpu} />
                <Meter value={row.memory} warning={row.memoryWarning} />
                <Text
                  adjustsFontSizeToFit
                  numberOfLines={1}
                  className={`w-[62px] text-right text-sm leading-[18px] tabular-nums ${row.diskWarning ? "text-warning-foreground" : "text-foreground"}`}
                >
                  {row.disk}
                </Text>
              </>
            )}
          </View>
          {row.capacity.length > 0 && (
            <Text className="text-xs leading-[18px] text-foreground-muted tabular-nums">
              {row.capacity.join("\n")}
            </Text>
          )}
        </View>
      ))}
    </View>
  );
}
