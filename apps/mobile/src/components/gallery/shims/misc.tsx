// Web shims for the component gallery (no native modules in the browser).
import type { ReactNode } from "react";
import { View } from "react-native";
export const impactAsync = async () => {};
export const notificationAsync = async () => {};
export const selectionAsync = async () => {};
export const ImpactFeedbackStyle = { Light: "light", Medium: "medium", Heavy: "heavy" };
export const NotificationFeedbackType = { Success: "success", Warning: "warning", Error: "error" };
export const getLocales = () => [{ languageTag: new URLSearchParams(location.search).get("lang") ?? "en" }];
export const pickLang = (l: readonly string[]) => (l[0]?.startsWith("de") ? "de" : "en");
export function SafeAreaView({
  children,
  style,
  testID,
}: {
  children?: ReactNode;
  style?: object;
  testID?: string;
  edges?: string[];
}) {
  return (
    <View style={style} testID={testID}>
      {children}
    </View>
  );
}
export const SafeAreaProvider = ({ children }: { children: ReactNode }) => <>{children}</>;
export default function Svg({ children }: { children?: ReactNode }) {
  return <View>{children}</View>;
}
export const Path = () => null;
export const getItemAsync = async () => null;
export const setItemAsync = async () => {};
export const AccessibilityInfoShim = null;
