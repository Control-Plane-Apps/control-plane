import { Image } from "expo-image";

export function AssistantMark({ size = 30 }: { readonly size?: number }) {
  return (
    <Image
      accessible={false}
      source={require("../../../assets/project-marks/assistant.png")}
      contentFit="contain"
      style={{ width: size, height: size }}
    />
  );
}
