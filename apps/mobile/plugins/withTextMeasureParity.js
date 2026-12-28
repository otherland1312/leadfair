// Expo config plugin: React Native measures text with glyph ADVANCES (TextLayoutManager never calls
// StaticLayout.Builder.setUseBoundsForWidth), but since Android 15 a TextView of an app targeting SDK >= 35 lays its
// text out with glyph BOUNDS (useBoundsForWidth defaults to true). Faces whose glyphs overhang their advance (Noto
// Serif "J" / "f", Fira) then need a few px more than the box React Native gave them: the last word wraps onto a line
// the box cuts off ("Jonas Weber" -> "Jonas", "Off" 3.4 px too wide; Fira labels lost
// their last word). The app theme's TextView style turns bounds-for-width off, so drawing matches measuring again.
const { withAndroidStyles } = require("expo/config-plugins");

const STYLE = "LeadfairTextView";

module.exports = function withTextMeasureParity(config) {
  return withAndroidStyles(config, (c) => {
    const styles = c.modResults;
    const res = styles.resources;
    res.style = res.style || [];
    const theme = res.style.find((s) => s.$.name === "AppTheme");
    if (theme) {
      theme.item = (theme.item || []).filter((i) => i.$.name !== "android:textViewStyle");
      theme.item.push({ $: { name: "android:textViewStyle" }, _: `@style/${STYLE}` });
    }
    res.style = res.style.filter((s) => s.$.name !== STYLE);
    res.style.push({
      $: { name: STYLE, parent: "@android:style/Widget.TextView" },
      item: [{ $: { name: "android:useBoundsForWidth", "tools:targetApi": "35" }, _: "false" }],
    });
    res.$ = res.$ || {};
    res.$["xmlns:tools"] = res.$["xmlns:tools"] || "http://schemas.android.com/tools";
    return c;
  });
};
