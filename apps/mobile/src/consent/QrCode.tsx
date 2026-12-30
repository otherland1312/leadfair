// @relation(US-233-AC1, scope=file)
// QR code view. Dark modules on a light quiet zone in every theme (scanners expect dark on
// light): the two fixed visitor roles, identical in light, dark and high contrast.
import { useMemo } from "react";
import { View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { useTheme } from "../theme";
import { encodeQr } from "./qr.ts";

const QUIET = 4; // modules of quiet zone (spec minimum)

export function QrCode({
  value,
  size,
  testID,
  label,
}: {
  value: string;
  size: number;
  testID?: string;
  label: string;
}) {
  const t = useTheme();
  const q = useMemo(() => encodeQr(value), [value]);
  const d = useMemo(() => {
    let s = "";
    for (let y = 0; y < q.size; y++)
      for (let x = 0; x < q.size; x++) if (q.dark(x, y)) s += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
    return s;
  }, [q]);
  const n = q.size + 2 * QUIET;
  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      style={{ width: size, height: size, alignSelf: "center" }}
    >
      <Svg width={size} height={size} viewBox={`0 0 ${n} ${n}`}>
        <Rect x={0} y={0} width={n} height={n} fill={t.color.onVisitor} />
        <Path d={d} fill={t.color.visitorSurface} />
      </Svg>
    </View>
  );
}
