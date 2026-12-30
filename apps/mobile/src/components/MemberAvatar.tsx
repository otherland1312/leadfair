// @relation(US-125, scope=file)
// <MemberAvatar>: a colleague's photo or their initials, in the token sizes sm 32 / md 40 / lg 64
// (@leadfair/design-tokens/avatar, shared with the console). The photo comes from the phone's member photo directory
// (src/photos/store.ts: the cached team list and the own profile) and is shown from the downloaded file, so it
// works offline; without a file (no photo, not downloaded yet, failed) the initials show; me without a photo is a
// person icon. Decorative next to the name: hidden from screen readers.
import { useState } from "react";
import { Image, Text, View } from "react-native";
import {
  AVATAR_SPACE,
  avatarFace,
  memberInitials,
  type AvatarPhoto,
  type AvatarSize,
} from "@leadfair/design-tokens/avatar";
import { typeRole, sizes, useTheme } from "../theme";
import { Icon } from "./Icon";
import { useMemberPhoto } from "../photos/store";

export function MemberAvatar({
  name,
  me,
  userId,
  label,
  photo,
  size = "sm",
  testID,
}: {
  name: string;
  me?: boolean;
  userId?: string | null;
  label?: string | null;
  photo?: AvatarPhoto | null;
  size?: AvatarSize;
  testID?: string;
}) {
  const t = useTheme();
  const r = useMemberPhoto({
    me: !!me,
    userId: userId ?? null,
    label: label ?? null,
    name,
    ...(photo !== undefined ? { photo } : {}),
  });
  const [failed, setFailed] = useState<string | null>(null);
  const face = avatarFace({ name, photo: r.photo, localUri: r.uri, failed: failed !== null && failed === r.uri });
  const d = t.space[AVATAR_SPACE[size]];
  const text = size === "lg" ? typeRole(t, "body", "bold") : typeRole(t, "caption", "bold");
  // only the cached local file is drawn (never the signed URL itself): offline-safe and no network per render
  const local = face.kind === "photo" && face.uri.startsWith("file:") ? face.uri : null;
  return (
    <View
      testID={testID}
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={{
        width: d,
        height: d,
        borderRadius: d / 2,
        overflow: "hidden",
        backgroundColor: t.color.surfaceSunken,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {local ? (
        <Image
          testID={testID ? `${testID}-photo` : undefined}
          source={{ uri: local }}
          style={{ width: d, height: d }}
          onError={() => setFailed(local)}
        />
      ) : me ? (
        <Icon name="person" size={size === "lg" ? sizes(t).icon.lg : sizes(t).icon.md} color={t.color.text} />
      ) : (
        <Text testID={testID ? `${testID}-initials` : undefined} style={{ ...text, color: t.color.text }}>
          {face.kind === "initials" ? face.text : memberInitials(name)}
        </Text>
      )}
    </View>
  );
}
