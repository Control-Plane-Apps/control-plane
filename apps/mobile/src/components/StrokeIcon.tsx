import type { ColorValue } from "react-native";
import { Path, Svg } from "react-native-svg";
import { withUniwind } from "uniwind";

// A one-path 24 unit outline icon for paths outside the shared glyph set, themed like
// AppGlyph through `colorClassName`.
function StrokeIconView(props: {
  readonly d: string;
  readonly size: number;
  readonly strokeWidth: number;
  readonly color?: ColorValue;
}) {
  return (
    <Svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none">
      <Path
        d={props.d}
        stroke={props.color ?? "#000000"}
        strokeWidth={props.strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export const StrokeIcon = withUniwind(StrokeIconView, {
  color: { fromClassName: "colorClassName", styleProperty: "accentColor" },
});
