import { cn } from "../../lib/utils";

/**
 * Swatches for the color scheme thumbnails (Settings-Appearance.dc.html):
 * the app's light and dark canvas, sidebar, bars, composer and send dot.
 */
export const WORKBENCH_PREVIEW = {
  light: {
    canvas: "#ffffff",
    sidebar: "#f4f4f3",
    bar: "#e7e7e5",
    composer: "#ffffff",
    sendDot: "#1b1b19",
  },
  dark: {
    canvas: "#0d0e0f",
    sidebar: "#161718",
    bar: "#26272a",
    composer: "#1c1d1f",
    sendDot: "#ececeb",
  },
};
type ThemeCardPreviewColors = typeof WORKBENCH_PREVIEW.light;

const LINE = "rgba(127,127,127,0.28)";

/**
 * A miniature of the app: a sidebar with three rows, a header pill, two lines
 * of conversation and the composer with its send dot. Geometry is in
 * percentages so the frame can be any size.
 */
function ThemeWireframePane({
  colors,
  clip,
}: {
  colors: ThemeCardPreviewColors;
  clip?: "left" | "right" | undefined;
}) {
  return (
    <span
      className="absolute inset-0"
      style={
        clip === undefined
          ? undefined
          : { clipPath: clip === "left" ? "inset(0 50% 0 0)" : "inset(0 0 0 50%)" }
      }
    >
      <span className="absolute inset-0" style={{ background: colors.canvas }} />
      <span className="absolute inset-y-0 left-0 w-[26%]" style={{ background: colors.sidebar }} />
      {[
        { top: "12%", width: "17%" },
        { top: "25%", width: "13%" },
        { top: "38%", width: "15%" },
      ].map((row) => (
        <span
          className="absolute left-[4%] h-[7%] rounded-[3px]"
          key={row.top}
          style={{ top: row.top, width: row.width, background: colors.bar }}
        />
      ))}
      <span
        className="absolute top-[14%] right-[8%] h-[12%] w-[26%] rounded-[5px]"
        style={{ background: colors.bar }}
      />
      <span
        className="absolute top-[36%] left-[34%] h-[5%] w-[42%] rounded-[2px]"
        style={{ background: LINE }}
      />
      <span
        className="absolute top-[47%] left-[34%] h-[5%] w-[30%] rounded-[2px]"
        style={{ background: LINE }}
      />
      <span
        className="absolute right-[8%] bottom-[12%] left-[34%] h-[18%] rounded-[6px]"
        style={{ background: colors.composer, boxShadow: `inset 0 0 0 1px ${LINE}` }}
      />
      <span
        className="absolute right-[11%] bottom-[17%] size-[7px] rounded-[4px]"
        style={{ background: colors.sendDot }}
      />
    </span>
  );
}

export function ThemeWireframe({
  className,
  panes,
}: {
  /** Sizing and the outer ring; the pane geometry is percentage based. */
  className?: string;
  panes: ReadonlyArray<{ colors: ThemeCardPreviewColors; clip?: "left" | "right" }>;
}) {
  return (
    <span aria-hidden className={cn("relative block overflow-hidden", className)}>
      {panes.map((pane) => (
        <ThemeWireframePane clip={pane.clip} colors={pane.colors} key={pane.clip ?? "pane"} />
      ))}
    </span>
  );
}
