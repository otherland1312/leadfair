// Contact type chip + sheet (type-chip.md): the chip shows the type's icon only, 56 dp (discreet over the
// shoulder, XG-TR-5; no letter that could read as an A/B/C rating). The six words appear only
// inside the sheet and in the a11y label. Neutral colours, never coloured by value.
// In a Toast the chip holds the toast while its sheet is open, so the toast cannot time out under the thumb
// and the pick always goes to this chip's lead.
import { useState } from "react";
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Icon } from "./Icon";
import { CONTACT_TYPES, TYPE_A11Y, type ContactType } from "@leadfair/design-tokens/vocab";
import { sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { PressableBase } from "./PressableBase";
import { BottomSheet } from "./BottomSheet";
import { useToastControl } from "./Toast";
import { typeChipModel } from "./model/rating";

export type { ContactType };

export function TypeChip({
  value,
  onChange,
  testID = "type-chip",
}: {
  value: ContactType;
  onChange: (v: ContactType) => void;
  testID?: string;
}) {
  const t = useTheme();
  const { lang } = useI18n();
  const toast = useToastControl();
  const c = t.color;
  const [open, setOpen] = useState(false);
  const m = typeChipModel(value, lang);
  const close = () => {
    setOpen(false);
    toast.release();
  };
  return (
    <>
      <PressableBase
        testID={testID}
        size="booth"
        accessibilityLabel={m.a11y}
        onPress={() => {
          toast.hold();
          setOpen(true);
        }}
        style={{
          width: t.touch.booth,
          height: t.touch.booth,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: t.radius.md,
          backgroundColor: c.surfaceSunken,
          borderWidth: t.borderWidth.control,
          borderColor: c.borderStrong,
        }}
      >
        <Icon name={m.icon as keyof typeof Ionicons.glyphMap} size={sizes(t).icon.lg} color={c.text} />
      </PressableBase>
      <TypeSheet
        open={open}
        value={value}
        onClose={close}
        onPick={(v) => {
          onChange(v);
          close();
        }}
      />
    </>
  );
}

export function TypeSheet({
  open,
  value,
  onClose,
  onPick,
}: {
  open: boolean;
  value: ContactType;
  onClose: () => void;
  onPick: (v: ContactType) => void;
}) {
  const t = useTheme();
  const { lang } = useI18n();
  const c = t.color;
  return (
    <BottomSheet open={open} onClose={onClose} title={TYPE_A11Y[lang].sheet} testID="type-sheet">
      <View accessibilityRole="radiogroup" style={{ gap: t.space[2] }}>
        {CONTACT_TYPES.map((ty) => {
          const m = typeChipModel(ty, lang);
          const on = ty === value;
          return (
            <PressableBase
              key={ty}
              testID={`type-${ty}`}
              size="booth"
              feedback="type"
              pressed="fill"
              accessibilityRole="radio"
              accessibilityState={{ selected: on, checked: on }}
              accessibilityLabel={m.word}
              onPress={() => onPick(ty)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: t.space[3],
                paddingHorizontal: t.space[4],
                borderRadius: t.radius.md,
                borderWidth: t.borderWidth.control,
                borderColor: on ? c.brand : c.border,
                backgroundColor: on ? c.brandSubtle : c.surface,
              }}
            >
              <Icon
                name={m.icon as keyof typeof Ionicons.glyphMap}
                size={sizes(t).icon.md}
                color={on ? c.brandText : c.text}
                alignTo={["body", on ? "semibold" : "regular"]}
              />
              <Text
                style={{
                  ...typeRole(t, "body", on ? "semibold" : "regular"),
                  color: on ? c.brandText : c.text,
                  flex: 1,
                }}
              >
                {m.word}
              </Text>
              {on ? (
                <Icon name="checkmark" size={sizes(t).icon.md} color={c.brandText} alignTo={["body", "semibold"]} />
              ) : null}
            </PressableBase>
          );
        })}
      </View>
    </BottomSheet>
  );
}
