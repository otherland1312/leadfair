// Writes the generated OpenAPI 3.1 document and the static API reference (SPEC-17):
//   docs/api/openapi.json, docs/api/index.html
// `node tools/api/build-docs.ts --check` fails when the committed files are out of date (CI).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { offlineSpec } from "../../apps/api/src/v1/spec.ts";
import { renderDocs } from "../../apps/api/src/v1/docs.ts";

const dir = join(import.meta.dirname, "../../docs/api");
const spec = offlineSpec();
const files: [string, string][] = [
  [join(dir, "openapi.json"), `${JSON.stringify(spec, null, 2)}\n`],
  [join(dir, "index.html"), renderDocs(spec as never)],
];
if (process.argv.includes("--check")) {
  const stale = files.filter(([f, c]) => {
    try {
      return readFileSync(f, "utf8") !== c;
    } catch {
      return true;
    }
  });
  if (stale.length) {
    console.error(`out of date: ${stale.map(([f]) => f).join(", ")}; run node tools/api/build-docs.ts`);
    process.exit(1);
  }
  console.log("api docs up to date");
} else {
  for (const [f, c] of files) writeFileSync(f, c);
  console.log(`wrote ${files.map(([f]) => f).join(", ")}`);
}
