// Server-side decode with a hard time limit (defence in depth for admin regexes): the match
// runs in a vm context that V8 interrupts after `timeoutMs`. Server only (node:vm).
import vm from "node:vm";
import { decodeBadge, type BadgePattern, type Decoded } from "@leadfair/badge-decode";

export class PatternTimeout extends Error {}

export function decodeBadgeGuarded(payload: string, patterns: readonly BadgePattern[], timeoutMs = 50): Decoded {
  if (!patterns.length) return decodeBadge(payload, []);
  const ctx = vm.createContext({
    decode: decodeBadge,
    payload,
    patterns: JSON.parse(JSON.stringify(patterns)) as BadgePattern[],
  });
  try {
    return JSON.parse(
      vm.runInContext("JSON.stringify(decode(payload, patterns))", ctx, { timeout: timeoutMs }),
    ) as Decoded;
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT")
      throw new PatternTimeout(`badge pattern took longer than ${timeoutMs} ms`);
    throw e;
  }
}
