import { DEFAULT_VIRTUAL_FILE_METRICS } from "@pierre/diffs";
import { workbenchTextScale } from "~/appearanceFonts";
import { useClientSettings } from "~/hooks/useSettings";

/** Match the virtual row geometry to Pierre's 1.25rem source lines. */
export function useSourceFileMetrics() {
  const scale = useClientSettings((settings) => workbenchTextScale(settings.fontSizeInterface));
  return {
    ...DEFAULT_VIRTUAL_FILE_METRICS,
    lineHeight: DEFAULT_VIRTUAL_FILE_METRICS.lineHeight * scale,
  };
}
