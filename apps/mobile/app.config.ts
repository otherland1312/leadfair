// Android App Links / iOS universal links for the sign-in pages: the
// app opens https://<APP_LINK_HOST>/i/… /j/… /l/… directly (autoVerify against the API's
// /.well-known/assetlinks.json, which lists ANDROID_CERT_SHA256). The host is the deployment's public API
// host and is set at build time; without APP_LINK_HOST the build is unchanged (the landing page's button
// still opens leadfair://login?…). Everything else stays in app.json.
import type { ConfigContext, ExpoConfig } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => {
  const host = process.env.APP_LINK_HOST?.trim();
  const base = config as ExpoConfig;
  if (!host || !/^[a-z0-9.-]+$/i.test(host)) return base;
  return {
    ...base,
    android: {
      ...base.android,
      intentFilters: [
        {
          action: "VIEW",
          autoVerify: true,
          data: ["i", "j", "l"].map((p) => ({ scheme: "https", host, pathPrefix: `/${p}/` })),
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
    },
    ios: { ...base.ios, associatedDomains: [`applinks:${host}`] },
  };
};
