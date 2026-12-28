// Web shim for the component gallery: Ionicons drawn from the bundled font + glyph map (same glyphs as the app).
import { Text } from "react-native";
// @ts-expect-error JSON import resolved by esbuild
import glyphs from "@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json";

const map = glyphs as Record<string, number>;
function Ionicons({
  name,
  size = 20,
  color,
  testID,
  accessibilityLabel,
  style,
}: {
  name: string;
  size?: number;
  color?: string;
  testID?: string;
  accessibilityLabel?: string;
  style?: unknown;
}) {
  const code = map[name];
  return (
    <Text
      testID={testID}
      accessibilityLabel={accessibilityLabel}
      style={[
        {
          fontFamily: "Ionicons",
          fontSize: size,
          lineHeight: size,
          color,
          width: size,
          height: size,
          textAlign: "center",
        },
        style as object,
      ]}
    >
      {code ? String.fromCodePoint(code) : "?"}
    </Text>
  );
}
Ionicons.glyphMap = map;
export { Ionicons };
