// @relation(US-248, scope=range_start)
// Expo config plugin: the Teams / WhatsApp buttons appear only when the app is installed, which the
// phone checks with Linking.canOpenURL. Android 11+ answers that only for packages / schemes declared in the
// manifest's <queries> (package visibility); iOS only for schemes in LSApplicationQueriesSchemes. Calls (tel:) need
// neither. No call-log or phone-state permission is added: the app never reads or records calls.
const { withAndroidManifest, withInfoPlist } = require("expo/config-plugins");
// @relation(US-248, scope=range_end)

const PACKAGES = ["com.microsoft.teams", "com.whatsapp", "com.whatsapp.w4b"];
const SCHEMES = ["msteams", "whatsapp"];

module.exports = function withContactAppQueries(config) {
  config = withAndroidManifest(config, (c) => {
    const m = c.modResults.manifest;
    m.queries = m.queries || [{}];
    const q = m.queries[0];
    q.package = (q.package || []).filter((p) => !PACKAGES.includes(p.$["android:name"]));
    for (const name of PACKAGES) q.package.push({ $: { "android:name": name } });
    q.intent = (q.intent || []).filter((i) => !(i.data || []).some((d) => SCHEMES.includes(d.$["android:scheme"])));
    for (const scheme of SCHEMES)
      q.intent.push({
        action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
        data: [{ $: { "android:scheme": scheme } }],
      });
    return c;
  });
  return withInfoPlist(config, (c) => {
    const have = c.modResults.LSApplicationQueriesSchemes || [];
    c.modResults.LSApplicationQueriesSchemes = [...new Set([...have, ...SCHEMES])];
    return c;
  });
};
