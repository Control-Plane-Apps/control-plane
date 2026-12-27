import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/**
 * One-color Control Plane mark, matching the web ControlPlaneMark
 * (source: assets/prod/control-plane-mark-mono.svg). The viewBox is a tight square,
 * so width equals height.
 */
export function ControlPlaneMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const paint = { color: props.color, colorClassName: props.colorClassName, fill: "currentColor" };
  return (
    <Svg
      accessibilityLabel="Control Plane"
      height={props.height}
      width={props.height}
      viewBox="2.2 2 20 20"
    >
      <ThemedPath
        d="M3.1 2.42A9.6 9.6 0 0 1 3.1 21.58A.9 .9 0 0 1 2.2 20.68V3.32A.9 .9 0 0 1 3.1 2.42Z"
        {...paint}
      />
      <ThemedPath
        d="M7.75 2.41A9.6 9.6 0 0 1 7.75 21.59V21.27A10.8 10.8 0 0 0 7.75 2.73Z"
        {...paint}
      />
      <ThemedPath
        d="M12.95 2.41A9.6 9.6 0 0 1 12.95 21.59V21.27A10.8 10.8 0 0 0 12.95 2.73Z"
        {...paint}
      />
    </Svg>
  );
}
