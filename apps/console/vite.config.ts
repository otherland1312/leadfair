import { defineConfig } from "vite";

// Console SPA (SPEC-04). Served by the API under /console with a strict CSP (no inline scripts).
// `pnpm dev:console` proxies /api and /v1 to the API; API_PORT overrides the API's default port (8787, server.ts).
const api = `http://localhost:${process.env.API_PORT ?? 8787}`;

export default defineConfig({
  base: "/console/",
  esbuild: { jsx: "automatic" },
  server: { port: 5174, proxy: { "/api": api, "/v1": api } },
  build: { target: "es2022", outDir: "dist", emptyOutDir: true, sourcemap: false },
});
