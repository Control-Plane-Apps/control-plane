import { memo } from "react";
import { Circle, Svg } from "react-native-svg";

import { useMeterColors } from "./useUsageMeter";

export interface UsageRing {
  readonly driver: string;
  /** Share left, 0..100, or null when nothing is reported (an empty track). */
  readonly remaining: number | null;
  readonly out: boolean;
}

/**
 * Concentric rings, outermost first, each filled clockwise from the top by the
 * share left. A provider that is out draws a thin red circle instead, so the
 * one that stopped work reads at a glance. Static: no animation.
 */
export const UsageRings = memo(function UsageRings(props: {
  readonly rings: readonly UsageRing[];
  readonly size: number;
}) {
  const colors = useMeterColors();
  const count = Math.max(1, props.rings.length);
  const center = props.size / 2;
  const outer = center * 0.9;
  const step = outer / count;
  const strokeWidth = Math.min(props.size * 0.09, step * 0.64);
  return (
    <Svg
      width={props.size}
      height={props.size}
      viewBox={`0 0 ${props.size} ${props.size}`}
      accessible={false}
    >
      {props.rings.map((ring, index) => {
        const radius = outer - index * step;
        if (ring.out) {
          return (
            <Circle
              key={ring.driver}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={colors.out}
              strokeWidth={1}
            />
          );
        }
        const circumference = 2 * Math.PI * radius;
        const filled = (circumference * Math.max(0, Math.min(100, ring.remaining ?? 0))) / 100;
        return [
          <Circle
            key={`${ring.driver}:track`}
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke={colors.track}
            strokeWidth={strokeWidth}
          />,
          filled > 0 ? (
            <Circle
              key={`${ring.driver}:fill`}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={colors.provider(ring.driver)}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={`${filled} ${circumference}`}
              transform={`rotate(-90 ${center} ${center})`}
            />
          ) : null,
        ];
      })}
    </Svg>
  );
});
