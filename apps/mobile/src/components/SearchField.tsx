// Search field (DS): magnifier + one-line input + clear button in one booth-height row. The input
// fills the row's height (touch target = the whole row, was 43 dp) and centres its line with no font padding and
// no line height (inputText), so the placeholder and the typed text sit where the icon's optical centre is; the
// icon is aligned to the body text (Icon alignTo). Was inline in the Team tab, with the placeholder 2.3 dp below
// the magnifier (Android font padding + the theme's asymmetric EditText padding, seen on a phone).
import { useState } from "react";
import { TextInput, View } from "react-native";
import { inputText, sizes, useTheme } from "../theme";
import { Icon } from "./Icon";
import { PressableBase } from "./PressableBase";

export function SearchField(p: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  clearLabel: string;
  testID?: string;
}) {
  const t = useTheme();
  const c = t.color;
  const [focus, setFocus] = useState(false);
  const id = p.testID ?? "search";
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[2],
        minHeight: t.touch.booth,
        paddingLeft: t.space[3],
        borderRadius: t.radius.md,
        borderWidth: focus ? t.borderWidth.focus : t.borderWidth.control,
        borderColor: focus ? c.brand : c.borderStrong,
        backgroundColor: c.surface,
      }}
    >
      <Icon name="search" size={sizes(t).icon.md} color={c.muted} alignTo="body" />
      <TextInput
        testID={id}
        value={p.value}
        onChangeText={p.onChange}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        placeholder={p.placeholder}
        placeholderTextColor={c.muted}
        accessibilityLabel={p.placeholder}
        autoCorrect={false}
        returnKeyType="search"
        numberOfLines={1}
        style={{
          flex: 1,
          alignSelf: "stretch",
          paddingHorizontal: 0,
          color: c.text,
          textAlignVertical: "center",
          ...inputText(t, "body"),
        }}
      />
      {p.value ? (
        <PressableBase
          testID={`${id}-clear`}
          size="min"
          accessibilityLabel={p.clearLabel}
          onPress={() => p.onChange("")}
          style={{ alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="close-circle" size={sizes(t).icon.md} color={c.muted} />
        </PressableBase>
      ) : null}
    </View>
  );
}
