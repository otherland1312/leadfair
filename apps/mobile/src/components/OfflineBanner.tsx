// Banner (offline-banner.md v0.2), driven by the BannerTracker state machine in capture-core
// (debounce `timing.offline-debounce`, "back online" for the toast duration). Calm: offline is a state, not
// an error (B8): neutral status-local colours, not warning. `overlay` lays it over reserved space at the top
// of the list instead of pushing the list down; callers switch it on when they reserve the space.
import { Text, View } from "react-native";
import { Icon } from "./Icon";
import type { Banner } from "@leadfair/capture-core";
import { typeRole, sizes, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { PressableBase } from "./PressableBase";

export function OfflineBanner({ banner, onView, overlay }: { banner: Banner; onView?: () => void; overlay?: boolean }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  if (banner.kind === "hidden") return null;
  const spec =
    banner.kind === "offline"
      ? {
          fg: c.statusLocal,
          bg: c.statusLocalSubtle,
          icon: "cloud-offline-outline" as const,
          text: tr("banner.offline", { n: banner.unsent }),
        }
      : banner.kind === "syncing"
        ? {
            fg: c.statusSent,
            bg: c.statusSentSubtle,
            icon: "sync-outline" as const,
            text: tr("banner.syncing", { i: banner.done, n: banner.total }),
          }
        : banner.kind === "online"
          ? {
              fg: c.statusCrm,
              bg: c.statusCrmSubtle,
              icon: "cloud-done-outline" as const,
              text: tr("banner.online", { n: banner.sent }),
            }
          : {
              fg: c.statusNeeds,
              bg: c.statusNeedsSubtle,
              icon: "ellipse" as const,
              text: tr("banner.needs", { n: banner.count }),
            };
  return (
    <View
      testID={`banner-${banner.kind}`}
      accessibilityLiveRegion="polite"
      accessibilityLabel={spec.text}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[3],
        minHeight: t.touch.booth,
        paddingVertical: t.space[1],
        paddingHorizontal: t.space[4],
        backgroundColor: spec.bg,
        zIndex: t.z.banner,
        ...(overlay ? { position: "absolute", top: 0, left: 0, right: 0, ...t.elevation[1].native } : null),
      }}
    >
      <Icon
        name={spec.icon}
        size={banner.kind === "needs" ? sizes(t).dot * 1.5 : sizes(t).icon.md}
        color={spec.fg}
        alignTo={["support", "medium"]}
      />
      <Text style={{ ...typeRole(t, "support", "medium"), color: spec.fg, flex: 1 }}>{spec.text}</Text>
      {banner.kind === "needs" && onView ? (
        <PressableBase
          testID="banner-view"
          size="min"
          accessibilityLabel={tr("banner.view")}
          onPress={onView}
          style={{ justifyContent: "center", paddingHorizontal: t.space[2] }}
        >
          <Text style={{ ...typeRole(t, "support", "semibold"), color: spec.fg, textDecorationLine: "underline" }}>
            {tr("banner.view")}
          </Text>
        </PressableBase>
      ) : null}
    </View>
  );
}
