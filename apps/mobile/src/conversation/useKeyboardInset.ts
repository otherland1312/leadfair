// Keyboard height for screens with a composer pinned above the keyboard. The app draws edge to edge on
// Android, where the window is not resized for the keyboard and KeyboardAvoidingView mis-measures it, so
// the screen pads its bottom by the keyboard's height itself (0 when hidden).
import { useEffect, useState } from "react";
import { Dimensions, Keyboard, Platform } from "react-native";

export function useKeyboardInset(): number {
  const [h, setH] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", (e) => {
      // the real overlap: screen bottom minus the keyboard's top edge (`height` alone misses the navigation
      // bar strip on edge-to-edge Android and clipped the composer's footer line)
      const overlap = Dimensions.get("screen").height - e.endCoordinates.screenY;
      setH(Math.max(e.endCoordinates.height, overlap));
    });
    const hide = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", () => setH(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return h;
}
