// @relation(US-212, scope=range_start)
// Expo config plugin of the card-capture module:
// - share sheet: MainActivity accepts SEND / SEND_MULTIPLE of image/* (D15)
// - fixture build: with LEADFAIR_EN1=1 at prebuild, the manifest flag `app.leadfair.en1` and cleartext HTTP (the
//   emulator talks to http://10.0.2.2) are set; without it both are removed. The fixture
//   source itself is a separate Gradle source set (-PleadfairEn1=true).
// - Permissions the prebuild template adds but the app does not use are removed.
const { withAndroidManifest, AndroidConfig } = require("expo/config-plugins");
// @relation(US-212, scope=range_end)

function addShareFilters(activity) {
  activity["intent-filter"] = activity["intent-filter"] || [];
  for (const action of ["android.intent.action.SEND", "android.intent.action.SEND_MULTIPLE"]) {
    const exists = activity["intent-filter"].some((f) => (f.action || []).some((a) => a.$["android:name"] === action));
    if (exists) continue;
    activity["intent-filter"].push({
      action: [{ $: { "android:name": action } }],
      category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
      data: [{ $: { "android:mimeType": "image/*" } }],
    });
  }
}

module.exports = function withCardCapture(config) {
  return withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults);
    addShareFilters(AndroidConfig.Manifest.getMainActivityOrThrow(c.modResults));
    const en1 = process.env.LEADFAIR_EN1 === "1";
    app["meta-data"] = (app["meta-data"] || []).filter((m) => m.$["android:name"] !== "app.leadfair.en1");
    if (en1) app["meta-data"].push({ $: { "android:name": "app.leadfair.en1", "android:value": "true" } });
    if (en1) app.$["android:usesCleartextTraffic"] = "true";
    else delete app.$["android:usesCleartextTraffic"];
    const manifest = c.modResults.manifest;
    manifest.$["xmlns:tools"] = manifest.$["xmlns:tools"] || "http://schemas.android.com/tools";
    const blocked = [
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
    ];
    manifest["uses-permission"] = (manifest["uses-permission"] || []).filter(
      (p) => !blocked.includes(p.$["android:name"]),
    );
    for (const name of blocked)
      manifest["uses-permission"].push({ $: { "android:name": name, "tools:node": "remove" } });
    return c;
  });
};
