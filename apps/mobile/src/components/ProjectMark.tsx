import {
  isGlobalAssistant,
  resolveProjectMark,
  type ProjectMarkId,
  type ProjectSource,
} from "@t3tools/contracts";
import { Image } from "expo-image";

import { AssistantMark } from "../features/assistant/AssistantMark";

const marks = {
  twin: require("../../assets/project-marks/twin.png"),
  moon: require("../../assets/project-marks/moon.png"),
  arch: require("../../assets/project-marks/arch.png"),
  cross: require("../../assets/project-marks/cross.png"),
  peak: require("../../assets/project-marks/peak.png"),
  diamond: require("../../assets/project-marks/diamond.png"),
  trio: require("../../assets/project-marks/trio.png"),
  waves: require("../../assets/project-marks/waves.png"),
  leaf: require("../../assets/project-marks/leaf.png"),
  ring: require("../../assets/project-marks/ring.png"),
  petals: require("../../assets/project-marks/petals.png"),
  stack: require("../../assets/project-marks/stack.png"),
  sunset: require("../../assets/project-marks/sunset.png"),
  corner: require("../../assets/project-marks/corner.png"),
  seed: require("../../assets/project-marks/seed.png"),
  hex: require("../../assets/project-marks/hex.png"),
  crescent: require("../../assets/project-marks/crescent.png"),
  ridge: require("../../assets/project-marks/ridge.png"),
  tile: require("../../assets/project-marks/tile.png"),
  drop: require("../../assets/project-marks/drop.png"),
} satisfies Record<ProjectMarkId, number>;

/** Both appearances use the same transparent art, printed edges and multiply-blended overlaps. */
export function ProjectMark({
  assistant,
  projectTitle,
  projectId,
  mark,
  size = 30,
}: {
  readonly assistant?: ProjectSource["assistant"];
  readonly projectTitle: string;
  readonly projectId: string;
  readonly mark?: string | null | undefined;
  readonly size?: number;
}) {
  if (isGlobalAssistant({ assistant })) return <AssistantMark size={size} />;
  return (
    <Image
      accessible={false}
      source={marks[resolveProjectMark({ id: projectId, title: projectTitle, mark })]}
      contentFit="contain"
      style={{ width: size, height: size }}
    />
  );
}
