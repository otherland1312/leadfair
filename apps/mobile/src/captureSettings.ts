// Capture feel settings kept on the device: the capture sound (tokens.feedback.sound-capture: "off by
// default, toggle in settings; halls are loud, booths are quiet"). One shared value, so a change in
// Settings reaches an open camera without a reload.
import { useEffect, useState } from "react";
import * as SecureStore from "expo-secure-store";

const SOUND_KEY = "lc.capture-sound";
let sound = false;
let loaded = false;
const subs = new Set<(v: boolean) => void>();

function load(): void {
  if (loaded) return;
  loaded = true;
  SecureStore.getItemAsync(SOUND_KEY)
    .then((v) => {
      sound = v === "1";
      subs.forEach((f) => f(sound));
    })
    .catch(() => {});
}

export function useCaptureSound(): [boolean, (on: boolean) => void] {
  const [v, setV] = useState(sound);
  useEffect(() => {
    load();
    subs.add(setV);
    setV(sound);
    return () => {
      subs.delete(setV);
    };
  }, []);
  const set = (on: boolean) => {
    sound = on;
    subs.forEach((f) => f(on));
    SecureStore.setItemAsync(SOUND_KEY, on ? "1" : "0").catch(() => {});
  };
  return [v, set];
}
