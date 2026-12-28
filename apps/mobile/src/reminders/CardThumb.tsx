// Card thumbnail (the cropped card at 1.6) for list rows, the unfinished sheet and the
// lead header: the capture flow's encrypted thumbnail by its `leadfaircard://` ref, else the lead's own card image, else
// the caller's placeholder.
import type { ReactNode } from "react";
import { Image } from "react-native";
import { sizes, useTheme } from "../theme";
import { useThumb } from "./hooks";

export function CardThumb({
  imageRef,
  fallback,
  placeholder,
  testID,
  scale = 1,
}: {
  imageRef: string | null | undefined;
  fallback?: string | null;
  placeholder: ReactNode;
  testID?: string;
  scale?: number;
}) {
  const t = useTheme();
  const uri = useThumb(imageRef, fallback);
  const h = sizes(t).avatar * scale;
  if (!uri) return <>{placeholder}</>;
  return (
    <Image
      testID={testID}
      source={{ uri }}
      accessibilityIgnoresInvertColors
      style={{ width: h * 1.6, height: h, borderRadius: t.radius.sm, backgroundColor: t.color.surfaceSunken }}
      resizeMode="cover"
    />
  );
}
