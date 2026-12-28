// Canonical JSON: recursively sorted keys, undefined dropped. Used for hash chains and
// replay keys, so the same value always hashes the same regardless of key order (jsonb
// reorders keys on the way back from Postgres).
import { createHash } from "node:crypto";

export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("canonical: non-finite number");
    return JSON.stringify(v) ?? "null";
  }
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonical(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

export const sha256hex = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
