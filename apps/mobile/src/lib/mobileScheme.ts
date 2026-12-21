import Constants from "expo-constants";
import { registeredScheme } from "./appLinking";

export const mobileScheme = registeredScheme(Constants.expoConfig?.scheme);
