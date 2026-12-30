// @relation(US-213, US-222, scope=file)
// BoothField = the DS TextField (text-field.md v0.2, same look, same tokens) plus `autoFocus` and `onFocus`,
// which the DS component does not take yet: the type-in form needs the first name focused, the field check shows the card crop
// while a "Please check" field has focus. Temporary adapter: once TextField takes both props,
// this file goes.
import { useState } from "react";
import { Text, TextInput, View, type KeyboardTypeOptions } from "react-native";
import { Icon } from "../components/Icon";
import { inputText, typeRole, sizes, useTheme } from "../theme";

export function BoothField(p: {
  autoFocus?: boolean;
  onFocus?: () => void;
  label: string;
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  required?: boolean;
  requiredHint?: string;
  check?: string;
  error?: string;
  placeholder?: string;
  keyboard?: KeyboardTypeOptions;
  multiline?: boolean;
  autoCapitalize?: "none" | "words" | "sentences";
  maxLength?: number;
  disabled?: boolean;
  testID?: string;
}) {
  const t = useTheme();
  const c = t.color;
  const [focus, setFocus] = useState(false);
  const borderColor = p.error ? c.danger : p.check ? c.warning : focus ? c.brand : c.borderStrong;
  return (
    <View style={{ gap: t.space[1] }}>
      <Text
        style={{ ...typeRole(t, "support", "semibold"), color: c.text }}
        accessibilityLabel={p.required ? `${p.label}, ${p.requiredHint ?? "required"}` : p.label}
      >
        {p.label}
        {p.required ? <Text style={{ color: c.danger }}> *</Text> : null}
      </Text>
      <View style={{ flexDirection: "row" }}>
        {p.check && !focus ? (
          <View
            testID={p.testID ? `${p.testID}-check-bar` : undefined}
            style={{
              width: sizes(t).errorBar,
              borderRadius: t.radius.pill,
              backgroundColor: c.warning,
              marginRight: t.space[1],
            }}
          />
        ) : null}
        <View style={{ flex: 1 }}>
          <TextInput
            testID={p.testID}
            value={p.value}
            onChangeText={p.onChange}
            autoFocus={p.autoFocus}
            onFocus={() => {
              setFocus(true);
              p.onFocus?.();
            }}
            onBlur={() => {
              setFocus(false);
              p.onBlur?.();
            }}
            placeholder={p.placeholder}
            placeholderTextColor={c.muted}
            keyboardType={p.keyboard}
            autoCorrect={false}
            autoCapitalize={p.autoCapitalize ?? "sentences"}
            multiline={p.multiline}
            maxLength={p.maxLength}
            accessibilityLabel={p.label}
            editable={!p.disabled}
            accessibilityState={{ disabled: !!p.disabled }}
            style={{
              minHeight: p.multiline ? t.touch.booth * 2 : t.touch.booth,
              paddingHorizontal: t.space[4],
              borderRadius: t.radius.md,
              borderWidth: focus ? t.borderWidth.focus : t.borderWidth.control,
              borderStyle: p.check && !focus ? "dashed" : "solid",
              borderColor,
              backgroundColor: p.disabled ? c.surfaceSunken : c.surface,
              color: p.disabled ? c.muted : c.text,
              // single line: no line height / font padding, so placeholder and typed text share one centre
              ...(p.multiline ? typeRole(t, "body") : inputText(t, "body")),
              paddingVertical: p.multiline ? t.space[3] : 0,
              textAlignVertical: p.multiline ? "top" : "center",
            }}
          />
        </View>
      </View>
      {p.error || p.check ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[1] }}>
          <Icon name="warning" size={sizes(t).icon.sm} color={p.error ? c.danger : c.warning} alignTo="caption" />
          <Text style={{ ...typeRole(t, "caption"), color: p.error ? c.danger : c.warning }}>{p.error ?? p.check}</Text>
        </View>
      ) : null}
    </View>
  );
}
