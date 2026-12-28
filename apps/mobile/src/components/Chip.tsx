// Chip / choice (chip.md): every option visible, one tap. Selected chips carry a check icon, so the
// state never depends on colour alone. Group errors outline every chip in `danger`.
import { Text } from "react-native";
import { Icon } from "./Icon";
import { typeRole, sizes, useTheme } from "../theme";
import { PressableBase } from "./PressableBase";

export function Chip(p: {
  label: string;
  selected: boolean;
  error?: boolean;
  multi?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const t = useTheme();
  const c = t.color;
  return (
    <PressableBase
      testID={p.testID}
      size="min"
      feedback="select"
      disabled={p.disabled}
      accessibilityRole={p.multi ? "checkbox" : "radio"}
      accessibilityState={{ checked: p.selected, selected: p.selected }}
      accessibilityLabel={p.label}
      onPress={p.onPress}
      style={({ pressed }) => ({
        paddingHorizontal: t.space[4],
        borderRadius: t.radius.pill,
        borderWidth: t.borderWidth.control,
        borderColor: p.error ? c.danger : p.selected ? c.brand : c.borderStrong,
        backgroundColor: pressed ? c.surfaceSunken : p.selected ? c.brandSubtle : c.surface,
        flexDirection: "row",
        alignItems: "center",
        gap: t.space[1],
      })}
    >
      {p.selected ? (
        <Icon name="checkmark" size={sizes(t).icon.md} color={c.brandText} alignTo={["body", "semibold"]} />
      ) : null}
      <Text
        style={{ ...typeRole(t, "body", p.selected ? "semibold" : "medium"), color: p.selected ? c.brandText : c.text }}
      >
        {p.label}
      </Text>
    </PressableBase>
  );
}
