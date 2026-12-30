// @relation(US-124, scope=file)
// The customer's logo: an image fitted into a box (contain) so wide and tall logos both keep the header's
// height and width budget; on a dark theme without a dark variant it sits on a white plate (brand.icon-bg).
import { Image, View } from "react-native";
import { tokens } from "@leadfair/design-tokens";
import { useTheme } from "../theme";
import { fitBox } from "../branding/model";
import type { CustomerBrand } from "../branding/context";

export function CustomerLogo({
  brand,
  maxHeight,
  maxWidth,
  testID,
  accessibilityRole,
  accessibilityLabel,
}: {
  brand: CustomerBrand;
  maxHeight: number;
  maxWidth: number;
  testID?: string;
  accessibilityRole?: "header" | "image";
  accessibilityLabel?: string;
}) {
  const t = useTheme();
  const pad = brand.plate ? t.space[1] : 0;
  const box = fitBox(brand.width, brand.height, maxWidth - 2 * pad, maxHeight - 2 * pad);
  return (
    <View
      testID={testID}
      accessible
      accessibilityRole={accessibilityRole ?? "image"}
      accessibilityLabel={accessibilityLabel ?? brand.name}
      style={{
        alignSelf: "flex-start",
        padding: pad,
        borderRadius: brand.plate ? t.radius.sm : 0,
        backgroundColor: brand.plate ? tokens.brand.iconBg : "transparent",
      }}
    >
      <Image
        testID={testID ? `${testID}-image` : undefined}
        source={{ uri: brand.uri }}
        style={{ width: box.width, height: box.height }}
        resizeMode="contain"
      />
    </View>
  );
}
