// Design harness, step 1: bundle the two component galleries into static pages (no server, no device).
//   phone:   apps/mobile/src/components/gallery/web.tsx via react-native-web (the real RN component files)
//   console: apps/console/src/ui/gallery/Gallery.tsx with tokens.css + styles.css
// Usage: node tools/design/build-gallery.mjs   -> tools/design/.out/{phone,console}/index.html
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const OUT = join(import.meta.dirname, ".out");
const mobileReq = createRequire(join(ROOT, "apps/mobile/package.json"));
const consoleReq = createRequire(join(ROOT, "apps/console/package.json"));
const esbuild = createRequire(consoleReq.resolve("vite"))("esbuild");
const SHIMS = join(ROOT, "apps/mobile/src/components/gallery/shims");
const vectorDir = dirname(mobileReq.resolve("@expo/vector-icons/package.json"));
// react-native-web is a harness-only tool, locked in tools/design/deps/package-lock.json (exact versions
// and integrity hashes) and installed with `npm ci` into the git-ignored .deps folder, so the app's pnpm
// lockfile and its react-dom peer resolution stay untouched. React + react-dom: the console's.
const LOCK = join(import.meta.dirname, "deps");
const DEPS = join(import.meta.dirname, ".deps");
if (!existsSync(join(DEPS, "node_modules/react-native-web/package.json"))) {
  mkdirSync(DEPS, { recursive: true });
  copyFileSync(join(LOCK, "package.json"), join(DEPS, "package.json"));
  copyFileSync(join(LOCK, "package-lock.json"), join(DEPS, "package-lock.json"));
  execFileSync("npm", ["ci", "--prefix", DEPS, "--legacy-peer-deps", "--prefer-offline", "--no-audit", "--no-fund"], {
    stdio: "inherit",
  });
}
const rnwReq = createRequire(join(DEPS, "node_modules/react-native-web/package.json"));

const page = (title, extraHead = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${extraHead}<link rel="stylesheet" href="gallery.css"></head><body style="margin:0"><div id="root"></div><script src="gallery.js"></script></body></html>`;

// ---- phone (react-native-web)
mkdirSync(join(OUT, "phone"), { recursive: true });
copyFileSync(
  join(vectorDir, "build/vendor/react-native-vector-icons/Fonts/Ionicons.ttf"),
  join(OUT, "phone/Ionicons.ttf"),
);
await esbuild.build({
  entryPoints: [join(ROOT, "apps/mobile/src/components/gallery/web.tsx")],
  bundle: true,
  outfile: join(OUT, "phone/gallery.js"),
  format: "iife",
  jsx: "automatic",
  loader: { ".json": "json" },
  define: { "process.env.NODE_ENV": '"production"', __DEV__: "false", global: "window" },
  resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".web.js", ".js", ".json"],
  nodePaths: [join(ROOT, "apps/mobile/node_modules"), join(DEPS, "node_modules")],
  alias: {
    "react-native": dirname(rnwReq.resolve("react-native-web/package.json")),
    react: dirname(consoleReq.resolve("react/package.json")),
    "react-dom": dirname(consoleReq.resolve("react-dom/package.json")),
    "@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json": join(
      vectorDir,
      "build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json",
    ),
    "@expo/vector-icons": join(SHIMS, "vector-icons.tsx"),
    "expo-haptics": join(SHIMS, "misc.tsx"),
    "expo-localization": join(SHIMS, "misc.tsx"),
    "expo-secure-store": join(SHIMS, "misc.tsx"),
    "@leadfair/capture-core": join(SHIMS, "misc.tsx"),
    "react-native-safe-area-context": join(SHIMS, "misc.tsx"),
    "react-native-svg": join(SHIMS, "misc.tsx"),
  },
  logLevel: "warning",
});
writeFileSync(
  join(OUT, "phone/gallery.css"),
  `@font-face{font-family:Ionicons;src:url(Ionicons.ttf) format("truetype")}html,body,#root{min-height:100%}body{font-family:Roboto,"Segoe UI",system-ui,sans-serif}`,
);
writeFileSync(join(OUT, "phone/index.html"), page("leadfair phone components v0.2"));

// ---- console (React DOM)
mkdirSync(join(OUT, "console"), { recursive: true });
await esbuild.build({
  entryPoints: [join(ROOT, "apps/console/src/ui/gallery/Gallery.tsx")],
  bundle: true,
  outdir: join(OUT, "console"),
  entryNames: "gallery",
  format: "iife",
  jsx: "automatic",
  loader: { ".ttf": "file", ".woff2": "file" }, // the brand fonts the console CSS imports (design-tokens/fonts)
  assetNames: "fonts/[name]",
  define: { "process.env.NODE_ENV": '"production"' },
  nodePaths: [join(ROOT, "apps/console/node_modules")],
  logLevel: "warning",
});
writeFileSync(join(OUT, "console/index.html"), page("leadfair console components v0.2"));
console.log(`galleries built in ${OUT}`);
