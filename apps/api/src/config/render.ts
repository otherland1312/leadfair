// Renders .env.example from the catalogue. `node apps/api/src/config/render.ts --write` rewrites the file;
// config.test.ts fails when the committed file differs from the rendered one.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV_CATALOGUE, type EnvVar } from "./catalogue.ts";

export const ENV_EXAMPLE_PATH = join(import.meta.dirname, "../../../../.env.example");

/** The placeholder of a generated secret: `pnpm setup:env` replaces it. */
export const secretPlaceholder = (v: EnvVar) => `<generate:${v.secret}>`;

export function renderEnvExample(): string {
  const out: string[] = [
    "# LeadFair configuration. Generated from apps/api/src/config/catalogue.ts: edit that file, then run",
    "# `node apps/api/src/config/render.ts --write`.",
    "#",
    "# Local development: `pnpm setup:env` copies this file to .env, generates every <generate:...> secret",
    "# and expands ${NAME} references. .env is git-ignored. Nothing in this file is a real secret.",
    "# Production: see deploy/README.md. Lines starting with `# NAME=` are optional and show the default.",
  ];
  for (const g of ENV_CATALOGUE) {
    out.push("", `# ---------- ${g.title} ----------`);
    for (const n of g.notes ?? []) out.push(`# ${n}`);
    for (const v of g.vars) {
      out.push(`# ${v.doc}${v.production ? " (required in production)" : ""}`);
      const value = v.secret ? secretPlaceholder(v) : (v.example ?? "");
      out.push(`${v.optional ? "# " : ""}${v.name}=${value}`);
    }
  }
  return out.join("\n") + "\n";
}

if (import.meta.main && process.argv.includes("--write")) {
  writeFileSync(ENV_EXAMPLE_PATH, renderEnvExample());
  console.log(`wrote ${ENV_EXAMPLE_PATH}`);
}
