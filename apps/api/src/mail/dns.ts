// @relation(US-119, scope=file)
// DNS lookups for sending-domain verification. System resolver in production; a stub in
// tests and the console E2E (DNS_MODE=stub, records from DNS_STUB_FILE, a JSON map
// {"txt": {"name": ["value"]}, "mx": {"name": ["host"]}} re-read on every lookup).
import { resolveMx, resolveTxt } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";

export interface DnsResolver {
  txt(name: string): Promise<string[]>;
  mx(name: string): Promise<string[]>;
}

const NOT_FOUND = new Set(["ENOTFOUND", "ENODATA", "ENONAME", "NXDOMAIN"]);
const soft = async <T>(f: () => Promise<T>, empty: T): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if (NOT_FOUND.has((e as { code?: string }).code ?? "")) return empty;
    throw e;
  }
};

export const systemDns: DnsResolver = {
  txt: (name) => soft(async () => (await resolveTxt(name)).map((parts) => parts.join("")), []),
  mx: (name) =>
    soft(
      async () =>
        (await resolveMx(name))
          .sort((a, b) => a.priority - b.priority)
          .map((r) => r.exchange.toLowerCase().replace(/\.$/, "")),
      [],
    ),
};

export interface DnsZone {
  txt?: Record<string, string[]>;
  mx?: Record<string, string[]>;
}

export class StubDns implements DnsResolver {
  zone: DnsZone;
  private file: string | undefined;
  constructor(zone: DnsZone = {}, file?: string) {
    this.zone = zone;
    this.file = file;
  }
  private z(): DnsZone {
    if (this.file && existsSync(this.file)) return JSON.parse(readFileSync(this.file, "utf8")) as DnsZone;
    return this.zone;
  }
  async txt(name: string) {
    return this.z().txt?.[name.toLowerCase()] ?? [];
  }
  async mx(name: string) {
    return (this.z().mx?.[name.toLowerCase()] ?? []).map((h) => h.toLowerCase());
  }
  set(kind: "txt" | "mx", name: string, values: string[]) {
    (this.zone[kind] ??= {})[name.toLowerCase()] = values;
  }
}

let current: DnsResolver | null = null;
/** The resolver the domain routes use; tests swap it with setDnsResolver. */
export function dns(): DnsResolver {
  if (!current) {
    if (process.env.DNS_MODE === "stub") {
      if (process.env.NODE_ENV === "production") throw new Error("DNS_MODE=stub is refused in production");
      current = new StubDns({}, process.env.DNS_STUB_FILE);
    } else current = systemDns;
  }
  return current;
}
export function setDnsResolver(r: DnsResolver | null) {
  current = r;
}
