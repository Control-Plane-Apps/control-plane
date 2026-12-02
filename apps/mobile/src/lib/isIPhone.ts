import { Platform } from "react-native";

export const isIPhone = Platform.OS === "ios" && !Platform.isPad;
