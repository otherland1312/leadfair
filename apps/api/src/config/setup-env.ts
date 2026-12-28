// `pnpm setup:env`: create .env for local development from .env.example. Every <generate:...> secret
// gets a fresh random value in the format its variable needs, and ${NAME} references are expanded (Node's
// --env-file does not expand them). An existing .env keeps its values; variables it lacks are appended
// (with fresh secrets). --force writes a new file. --example and --out pick other files (deploy/).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import type { SecretKind } from "./catalogue.ts";
import { ENV_EXAMPLE_PATH } from "./render.ts";

const ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const pick = (n: number, alphabet = ALNUM) =>
  Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");

export function generateSecret(kind: SecretKind): string {
  switch (kind) {
    case "key32-base64":
      return randomBytes(32).toString("base64");
    case "key32-base64url":
      return randomBytes(32).toString("base64url");
    case "hex32":
      return randomBytes(32).toString("hex");
    case "password":
      return pick(24);
    case "chars32":
      return pick(32);
    case "zitadel-admin":
      return `${pick(16)}-Aa1!`;
  }
}

const parse = (text: string) =>
  new Map(
    text.split("\n").flatMap((l) => {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l);
      return m ? [[m[1]!, m[2]!] as const] : [];
    }),
  );

/** .env text from .env.example text: secrets generated, references expanded (from `known` first). */
export function fillEnv(example: string, known: ReadonlyMap<string, string> = new Map()): string {
  const values = new Map<string, string>(known);
  const lines = example.split("\n").map((line) => {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) return line;
    const [, name, raw] = m as unknown as [string, string, string];
    const gen = /^<generate:([a-z0-9-]+)>$/.exec(raw);
    const value =
      known.get(name) ??
      (gen
        ? generateSecret(gen[1] as SecretKind)
        : raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, ref: string) => values.get(ref) ?? ""));
    values.set(name, value);
    return `${name}=${value}`;
  });
  return lines.join("\n");
}

/** Variables of the example that `existing` lacks, filled in, as lines to append ("" when complete). */
export function missingEnv(existing: string, example: string): string {
  const have = parse(existing);
  const filled = parse(fillEnv(example, have));
  const add = [...filled].filter(([k]) => !have.has(k)).map(([k, v]) => `${k}=${v}`);
  return add.length ? `\n# added by pnpm setup:env\n${add.join("\n")}\n` : "";
}

/**
 * The .env after `pnpm setup:env` on an existing file: placeholders of a copied example (`<generate:...>`,
 * `${NAME}`) are filled, values already set stay, variables of the example it lacks are appended.
 */
export function completeEnv(existing: string, example: string): string {
  const own = /=(<generate:|.*\$\{)/m.test(existing) ? fillEnv(existing) : existing;
  return own + missingEnv(own, example);
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

if (import.meta.main) {
  // --example deploy/env.example --out deploy/.env: the production template of deploy/
  const target = resolve(arg("--out") ?? join(ENV_EXAMPLE_PATH, "../.env"));
  const example = readFileSync(resolve(arg("--example") ?? ENV_EXAMPLE_PATH), "utf8");
  if (existsSync(target) && !process.argv.includes("--force")) {
    const before = readFileSync(target, "utf8");
    const after = completeEnv(before, example);
    if (after !== before) writeFileSync(target, after, { mode: 0o600 });
    console.log(after !== before ? `filled the missing values of ${target}` : `${target} is complete`);
  } else {
    writeFileSync(target, fillEnv(example), { mode: 0o600 });
    console.log(`wrote ${target} with fresh secrets`);
  }
}
