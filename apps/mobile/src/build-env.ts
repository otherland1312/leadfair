// The build kind of this app binary. Expo inlines EXPO_PUBLIC_* at bundle time, so each one is read by its full name.
import { Platform } from "react-native";
import Constants from "expo-constants";
import { apiBaseFor, captureLogEnabled, type BuildKind } from "./build";

export const BUILD: BuildKind = {
  dev: typeof __DEV__ !== "undefined" && __DEV__,
  fixture: process.env.EXPO_PUBLIC_EN1 === "1",
  apiUrl: process.env.EXPO_PUBLIC_API_URL,
  android: Platform.OS === "android",
};

/** The app version, from app.json (`expo.version`): the one place a release changes it. */
export const APP_VERSION: string = Constants.expoConfig?.version ?? "0.0.0";

/** The API before sign-in; null = this release build has no EXPO_PUBLIC_API_URL (see apps/mobile/README.md). */
export const DEFAULT_API: string | null = apiBaseFor(BUILD);

export const CAPTURE_LOG = captureLogEnabled(BUILD);
