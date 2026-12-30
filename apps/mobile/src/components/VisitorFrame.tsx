// @relation(US-223, scope=file)
// Visitor frame (visitor-frame.md, B7, /231): the screen the visitor holds is "a different room".
// Header in `visitor-surface` with "For you / Für Sie" and a language switch (Deutsch · English as words,
// 56 dp, top right of the visitor header only); the visitor content in between (body at font.size.visitor,
// see `visitorText`); one bottom button "Give back to staff / Zurück an das Team". The system back is
// blocked while it is mounted (only "Give back" leaves); the route also sets `gestureEnabled: false`.
// Enters with a `motion.duration.audience-switch` cross-fade (none with reduced motion). The frame renders
// nothing of the staff UI: no score, rating, type, step counter (asserted by testIDs).
import { useEffect, useRef, type ReactNode } from "react";
import { Animated, BackHandler, Platform, ScrollView, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { sizes, useTheme, typeRole, type Theme } from "../theme";
import { translate, type Lang } from "../i18n";
import { PressableBase } from "./PressableBase";
import { Button } from "./Button";
import { useReducedMotion } from "./useReducedMotion";
import { CustomerLogo } from "./CustomerLogo";
import { useCustomerBrand } from "../branding/context";

/** Body text on the visitor screen: >= 18 px (XG-CL-7), line length kept short by the frame's padding. */
export function visitorText(t: Theme) {
  return {
    fontSize: t.font.size.visitor,
    lineHeight: Math.round(t.font.size.visitor * t.font.lineHeight.normal),
    color: t.color.text,
  };
}

const LANG_WORD: Record<Lang, string> = { de: "Deutsch", en: "English" };

export function VisitorFrame({
  lang,
  onLang,
  onGiveBack,
  children,
  testID = "visitor-frame",
}: {
  lang: Lang;
  onLang: (l: Lang) => void;
  onGiveBack: () => void;
  children: ReactNode;
  testID?: string;
}) {
  const t = useTheme();
  const c = t.color;
  const reduced = useReducedMotion();
  // @relation(US-124, scope=range_start)
  // The visitor sees the company they talk to, not the tool: its logo opens the visitor content
  const customer = useCustomerBrand();
  // @relation(US-124, scope=range_end)
  const { width } = useWindowDimensions();
  const fade = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  useEffect(() => {
    if (reduced) {
      fade.setValue(1);
      return;
    }
    Animated.timing(fade, { toValue: 1, duration: t.motion.duration.audienceSwitch, useNativeDriver: true }).start();
  }, [fade, reduced, t.motion.duration.audienceSwitch]);
  useEffect(() => {
    if (Platform.OS === "web") return; // no hardware back on the web gallery
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, []);
  // frame strings in the *visitor's* language, not the staff UI language
  const vt = (k: "ds.visitor.header" | "ds.visitor.giveback" | "ds.visitor.lang") => translate(lang, k);
  return (
    <Animated.View testID={testID} style={{ flex: 1, opacity: fade, backgroundColor: c.surface }}>
      <SafeAreaView edges={["top", "left", "right"]} style={{ backgroundColor: c.visitorSurface }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: t.space[2],
            paddingLeft: t.rhythm.insetScreen,
            paddingRight: t.space[2],
            minHeight: t.touch.booth,
          }}
        >
          <Text
            testID="visitor-header"
            accessibilityRole="header"
            style={{ ...typeRole(t, "title", "bold"), color: c.onVisitor, flex: 1 }}
          >
            {vt("ds.visitor.header")}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={vt("ds.visitor.lang")}
            style={{ flexDirection: "row", gap: t.space[1] }}
          >
            {(["de", "en"] as const).map((l) => {
              const on = l === lang;
              return (
                <PressableBase
                  key={l}
                  testID={`visitor-lang-${l}`}
                  size="booth"
                  accessibilityRole="radio"
                  accessibilityState={{ selected: on, checked: on }}
                  accessibilityLabel={LANG_WORD[l]}
                  onPress={() => onLang(l)}
                  style={{
                    paddingHorizontal: t.space[3],
                    justifyContent: "center",
                    borderRadius: t.radius.md,
                    borderBottomWidth: t.borderWidth.focus,
                    borderBottomColor: on ? c.visitorAccent : "transparent",
                  }}
                >
                  <Text style={{ ...typeRole(t, "support", on ? "bold" : "regular"), color: c.onVisitor }}>
                    {LANG_WORD[l]}
                  </Text>
                </PressableBase>
              );
            })}
          </View>
        </View>
      </SafeAreaView>
      <ScrollView
        contentContainerStyle={{ padding: t.rhythm.insetScreen, gap: t.rhythm.stackSection }}
        keyboardShouldPersistTaps="handled"
      >
        {customer ? (
          <CustomerLogo
            brand={customer}
            maxHeight={sizes(t).logoHeader}
            maxWidth={Math.round(width * 0.6)}
            testID="visitor-customer-logo"
          />
        ) : null}
        {children}
      </ScrollView>
      <SafeAreaView
        edges={["bottom"]}
        style={{ backgroundColor: c.surface, borderTopWidth: t.borderWidth.hairline, borderTopColor: c.border }}
      >
        <View style={{ padding: t.rhythm.insetScreen }}>
          <Button
            testID="visitor-giveback"
            label={vt("ds.visitor.giveback")}
            icon="swap-horizontal"
            onPress={onGiveBack}
          />
        </View>
      </SafeAreaView>
    </Animated.View>
  );
}
