// Screen scaffold: safe area, token background, optional header and bottom dock.
import type { ComponentType, ReactNode } from "react";
import { Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Icon } from "./Icon";
import { typeRole, sizes, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { Logo } from "./Logo";
import { CustomerLogo } from "./CustomerLogo";
import { useCustomerBrand } from "../branding/context";
import { PressableBase } from "./PressableBase";

// @relation(US-247, scope=range_start)
/**
 * One overlay drawn on top of every screen (the help request banner). Registered by the app root, so
 * this design-system scaffold does not depend on app features; a View after the native stack would sit under its
 * screens, so the overlay lives inside each screen.
 */
let Overlay: ComponentType | null = null;
// @relation(US-247, scope=range_end)
export function setScreenOverlay(c: ComponentType | null) {
  Overlay = c;
}

// @relation(US-124, scope=range_start)
/**
 * `brand`: the title is drawn as the logo (the title string stays its accessible name): the customer's logo when the
 * workspace has one and its file is on the phone, else the leadfair lockup.
 */
export function Screen(p: {
  title?: string;
  titleTestID?: string;
  brand?: boolean;
  subtitle?: string;
  onBack?: () => void;
  right?: ReactNode;
  children: ReactNode;
  dock?: ReactNode;
  top?: ReactNode;
  progress?: number;
}) {
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const customer = useCustomerBrand();
  const { width } = useWindowDimensions();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={["top", "left", "right"]}>
      {p.top}
      {p.title ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: t.space[2],
            paddingHorizontal: t.space[4],
            paddingVertical: t.space[2],
            minHeight: t.touch.booth,
          }}
        >
          {p.onBack ? (
            <PressableBase
              testID="screen-back"
              size="min"
              accessibilityLabel={tr("ds.back")}
              onPress={p.onBack}
              style={{ justifyContent: "center" }}
            >
              <Icon name="chevron-back" size={sizes(t).icon.lg} color={c.text} />
            </PressableBase>
          ) : null}
          <View style={{ flex: 1 }}>
            {p.brand && customer ? (
              <CustomerLogo
                brand={customer}
                maxHeight={sizes(t).logoHeader}
                maxWidth={Math.round(width * 0.6)}
                testID={p.titleTestID}
                accessibilityRole="header"
                accessibilityLabel={p.title}
              />
            ) : p.brand ? (
              <Logo
                kind="lockup"
                height={sizes(t).logoHeader}
                testID={p.titleTestID}
                accessibilityRole="header"
                accessibilityLabel={p.title}
              />
            ) : (
              <Text
                testID={p.titleTestID}
                accessibilityRole="header"
                style={{ ...typeRole(t, "title", "bold"), color: c.text }}
              >
                {p.title}
              </Text>
            )}
            {p.subtitle ? <Text style={{ ...typeRole(t, "support"), color: c.muted }}>{p.subtitle}</Text> : null}
          </View>
          {p.right}
        </View>
      ) : null}
      {p.progress !== undefined ? (
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: Math.round(p.progress * 100) }}
          style={{
            height: sizes(t).progress,
            marginHorizontal: t.rhythm.insetScreen,
            backgroundColor: c.surfaceSunken,
            borderRadius: t.radius.pill,
          }}
        >
          <View
            style={{
              width: `${Math.round(p.progress * 100)}%`,
              height: "100%",
              backgroundColor: c.brand,
              borderRadius: t.radius.pill,
            }}
          />
        </View>
      ) : null}
      <View style={{ flex: 1 }}>{p.children}</View>
      {p.dock ? (
        <SafeAreaView
          edges={["bottom"]}
          style={{ backgroundColor: c.surface, borderTopWidth: t.borderWidth.hairline, borderTopColor: c.border }}
        >
          <View style={{ flexDirection: "row", gap: t.space[3], padding: t.space[4] }}>{p.dock}</View>
        </SafeAreaView>
      ) : null}
      {Overlay ? <Overlay /> : null}
    </SafeAreaView>
  );
}
// @relation(US-124, scope=range_end)
