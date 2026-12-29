// The leadfair logo (docs/design/brand.md): mark or lockup (mark + "leadfair" wordmark as outlines, no font).
// Colours are the theme's logo roles: brand navy + saffron on light themes, single-colour white on dark ones.
// The geometry lives in @leadfair/design-tokens/brand, shared with the icon build, console and API pages.
import { View } from "react-native";
import Svg, { G, Path } from "react-native-svg";
import {
  BRACKETS,
  BRACKET_STROKE,
  CARD_ACCENT,
  CARD_INK,
  CARD_TRANSFORM,
  LOCKUP_WIDTH,
  MARK_SIZE,
  WORDMARK,
} from "@leadfair/design-tokens/brand";
import { useTheme } from "../theme";

export function Logo({
  kind = "lockup",
  height,
  accessibilityLabel,
  testID,
  accessibilityRole,
}: {
  kind?: "mark" | "lockup";
  height: number;
  accessibilityLabel: string;
  testID?: string;
  accessibilityRole?: "header" | "image";
}) {
  const t = useTheme();
  const ink = t.color.logoInk;
  const accent = t.color.logoAccent;
  const w = kind === "lockup" ? LOCKUP_WIDTH : MARK_SIZE;
  return (
    <View
      testID={testID}
      accessible
      accessibilityRole={accessibilityRole ?? "image"}
      accessibilityLabel={accessibilityLabel}
      style={{ alignSelf: "flex-start" }}
    >
      <Svg width={(height * w) / MARK_SIZE} height={height} viewBox={`0 0 ${w} ${MARK_SIZE}`}>
        <Path
          d={BRACKETS}
          fill="none"
          stroke={ink}
          strokeWidth={BRACKET_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <G transform={CARD_TRANSFORM}>
          <Path d={CARD_INK} fill={ink} />
          <Path d={CARD_ACCENT} fill={accent} />
        </G>
        {kind === "lockup" ? <Path d={WORDMARK.d} fill={ink} /> : null}
      </Svg>
    </View>
  );
}
