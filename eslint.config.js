// ESLint (flat config): typescript-eslint "recommended" without type-aware rules, so a full run stays fast.
// Formatting is Prettier's job (prettier.config.js); no stylistic rules here.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  // exhaustive-deps is off, but its disable comments still mark the dependency lists that are incomplete on purpose
  { linterOptions: { reportUnusedDisableDirectives: "off" } },
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/test-results/**",
      "**/.turbo/**",
      "tools/design/.out/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
      "apps/mobile/.expo/**",
      "eval/replay/**",
      "eval/reports/**",
      "docs/**",
      "requirements/**",
      "packages/design-tokens/src/brand-wordmark.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      // TypeScript resolves names itself; the core rule does not know type-only globals (typescript-eslint advice)
      "no-undef": "off",
      // untyped JSON at the edges (test clients, API answers in the console) is read with `any` on purpose
      "@typescript-eslint/no-explicit-any": "off",
      // `_`-prefixed names are deliberately unused (placeholders in signatures and destructuring)
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      // `ok && run()` and `cond ? a() : b()` as statements are an accepted idiom here
      "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
      // sanitisers (SVG, CSV import, mail headers, prompts) match control characters on purpose
      "no-control-regex": "off",
      // non-breaking and thin spaces inside strings, templates and patterns are content (typography, parsing)
      "no-irregular-whitespace": [
        "error",
        { skipStrings: true, skipTemplates: true, skipRegExps: true, skipComments: true },
      ],
      // API errors deliberately carry a public message only; the original error is logged where it is caught
      "preserve-caught-error": "off",
    },
  },
  {
    // CommonJS config and Expo plugin files
    files: ["**/*.cjs", "apps/mobile/**/*.js"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["apps/console/**/*.{ts,tsx}", "apps/mobile/**/*.{ts,tsx}", "packages/**/*.tsx"],
    plugins: { "react-hooks": reactHooks },
    rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "off" },
  },
);
