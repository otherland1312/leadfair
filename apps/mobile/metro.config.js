// Metro in the pnpm monorepo: Expo's default config detects the workspace root (SDK 52+).
// Workspace packages ship TypeScript sources with explicit ".ts" import suffixes (Node type
// stripping); Metro resolves those paths as they are.
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// node:* built-ins are only used by test doubles that the app never imports.
config.resolver.unstable_enablePackageExports = true;
module.exports = config;
