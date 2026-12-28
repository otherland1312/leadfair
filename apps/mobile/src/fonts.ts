// Bundled theme faces (packages/design-tokens/fonts, OFL) as Metro assets. Release builds embed the same files
// natively through the expo-font plugin in app.json; a dev client built before a face was added does not have
// it, so the ThemeProvider registers these at start-up and a new face shows after a JS reload, without a native
// rebuild. Assets ship inside the bundle: nothing is fetched from a network. Keep in sync with app.json (test).
import * as Font from "expo-font";

/* eslint-disable @typescript-eslint/no-require-imports */
export const FONT_ASSETS: Record<string, number> = {
  "NotoSerif-Regular": require("../../../packages/design-tokens/fonts/NotoSerif-Regular.ttf"),
  "NotoSerif-Bold": require("../../../packages/design-tokens/fonts/NotoSerif-Bold.ttf"),
  "NotoSerifDisplay-Medium": require("../../../packages/design-tokens/fonts/NotoSerifDisplay-Medium.ttf"),
  "NotoSerifDisplay-Light": require("../../../packages/design-tokens/fonts/NotoSerifDisplay-Light.ttf"),
  "FiraSansCondensed-ExtraBold": require("../../../packages/design-tokens/fonts/FiraSansCondensed-ExtraBold.ttf"),
  "FiraSans-Light": require("../../../packages/design-tokens/fonts/FiraSans-Light.ttf"),
  "Inter-Regular": require("../../../packages/design-tokens/fonts/Inter-Regular.ttf"),
  "Inter-Medium": require("../../../packages/design-tokens/fonts/Inter-Medium.ttf"),
  "Inter-SemiBold": require("../../../packages/design-tokens/fonts/Inter-SemiBold.ttf"),
  "Inter-Bold": require("../../../packages/design-tokens/fonts/Inter-Bold.ttf"),
  "JetBrainsMono-Medium": require("../../../packages/design-tokens/fonts/JetBrainsMono-Medium.ttf"),
};

/** Register the bundled faces with the running app (dev client); resolves when done or failed. */
export const registerFonts = (): Promise<void> => Font.loadAsync(FONT_ASSETS);
