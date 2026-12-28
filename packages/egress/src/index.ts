// SSRF-safe outbound HTTP for badge providers and customer-supplied webhook URLs (SPEC-18). Server only (node:dns/http/https).
//   - https only (http only when the operator allows it for development)
//   - no credentials in the URL; optional host and port allow-lists
//   - DNS is resolved first and EVERY resolved address must be public: loopback, private (RFC 1918),
//     CGNAT, link-local (incl. cloud metadata 169.254.169.254 / fd00:ec2::254), ULA, multicast,
//     documentation, benchmarking, reserved, IPv4-mapped/-compatible, NAT64, 6to4 and Teredo
//     addresses are refused (the embedded IPv4 address of 6to4 / mapped forms is checked too)
//   - the connection is pinned to the checked address (no DNS rebinding between check and connect)
//   - redirects are never followed (a 3xx is returned as a status)
//   - one total deadline covers DNS, connect, TLS, request and the response body; the response body
//     is capped (the request is destroyed beyond the cap)
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";

export interface EgressPolicy {
  allowHttp?: boolean;
  /** tests and local development only: allow private and loopback targets */
  allowPrivate?: boolean;
  /** host names (exact, or ".example.com" for subdomains); empty = any public host */
  allowHosts?: readonly string[];
  /** destination ports (default: any); webhooks in production: 443 and 8443 */
  allowPorts?: readonly number[];
  /** response body cap in bytes (default 256 KiB) */
  maxBytes?: number;
  /** total deadline in ms: DNS + connect + TLS + response body (default 8 s) */
  timeoutMs?: number;
  /** DNS resolver seam (tests) */
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
}

export interface EgressRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** false: resolve on the status line and headers, discard the body (webhook deliveries) */
  readBody?: boolean;
}

export interface EgressResponse {
  status: number;
  /** the address the connection was pinned to */
  address: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export type EgressFetch = (url: string, init?: EgressRequest) => Promise<EgressResponse>;

export class EgressRefused extends Error {
  readonly code = "egress_refused";
}
export class EgressTimeout extends Error {
  readonly code = "egress_timeout";
}

// ---------------------------------------------------------------- address classification
function v4ToInt(a: string): number {
  return a.split(".").reduce((n, o) => n * 256 + Number(o), 0) >>> 0;
}
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function v4Blocked(addr: string): boolean {
  const n = v4ToInt(addr);
  return V4_BLOCKED.some(([base, bits]) => n >>> (32 - bits) === v4ToInt(base) >>> (32 - bits));
}

/** Parse an IPv6 literal (any textual form, incl. an embedded dotted IPv4 tail) into 8 groups. */
export function parseV6(addr: string): number[] | null {
  let a = addr.toLowerCase();
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    if (isIP(dotted[2]!) !== 4) return null;
    const n = v4ToInt(dotted[2]!);
    tail = [n >>> 16, n & 0xffff];
    a = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const parts = a.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const rest = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const toNum = (g: string) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN);
  const h = head.map(toNum);
  const r = rest.map(toNum);
  if ([...h, ...r].some((x) => Number.isNaN(x))) return null;
  const fill = 8 - h.length - r.length - tail.length;
  if (parts.length === 1 ? fill !== 0 : fill < 1) return null;
  return [...h, ...new Array(parts.length === 2 ? fill : 0).fill(0), ...r, ...tail];
}

const v4Of = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;

export function isBlockedAddress(addr: string): boolean {
  const fam = isIP(addr);
  if (fam === 4) return v4Blocked(addr);
  if (fam !== 6) return true;
  const g = parseV6(addr);
  if (!g) return true;
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(8)) return true; // ::
  if (zeroTo(7) && g[7] === 1) return true; // ::1
  if (zeroTo(5) && g[5] === 0xffff) return v4Blocked(v4Of(g[6]!, g[7]!)); // ::ffff:a.b.c.d (mapped)
  if (zeroTo(6)) return true; // ::a.b.c.d (deprecated IPv4-compatible): never a real public target
  if (zeroTo(4) && g[4] === 0xffff && g[5] === 0) return true; // ::ffff:0:a.b.c.d (SIIT)
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  if (g[0] === 0x2001 && g[1] === 0) return true; // 2001::/32 Teredo (embeds an obfuscated IPv4)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x2001 && (g[1]! & 0xfff0) === 0x10) return true; // 2001:10::/28 ORCHID
  if (g[0] === 0x2002) return true; // 6to4 2002::/16: refused (relays reach the embedded IPv4)
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (incl. fd00:ec2::254 metadata)
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  if ((g[0]! & 0xe000) !== 0x2000) return true; // only 2000::/3 is global unicast
  return false;
}

function hostAllowed(host: string, allow: readonly string[] | undefined): boolean {
  if (!allow?.length) return true;
  const h = host.toLowerCase();
  return allow.some((e) => (e.startsWith(".") ? h.endsWith(e.toLowerCase()) : h === e.toLowerCase()));
}

/**
 * Static URL check (no DNS): scheme, credentials, host form, allow-list, literal addresses. Used when
 * a URL is stored (webhook subscription) and again before every request.
 */
export function checkUrl(
  raw: string,
  policy: Pick<EgressPolicy, "allowHttp" | "allowPrivate" | "allowHosts" | "allowPorts"> = {},
): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new EgressRefused("not a valid URL");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && policy.allowHttp))
    throw new EgressRefused(`scheme ${u.protocol} not allowed`);
  if (u.username || u.password) throw new EgressRefused("credentials in URL not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new EgressRefused("no host");
  if (!hostAllowed(host, policy.allowHosts)) throw new EgressRefused("host not on the allow-list");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (policy.allowPorts && !policy.allowPorts.includes(port)) throw new EgressRefused(`port ${port} not allowed`);
  if (!policy.allowPrivate) {
    if (isIP(host) && isBlockedAddress(host)) throw new EgressRefused("target address is not public");
    const h = host.toLowerCase().replace(/\.$/, "");
    if (
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h.endsWith(".home.arpa") ||
      (!h.includes(".") && !isIP(h))
    ) {
      throw new EgressRefused("target host is not public");
    }
  }
  return u;
}

const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family }));

/** Resolve and check a host: every address must be public (unless allowPrivate). Returns the pinned address. */
export async function resolvePublic(
  host: string,
  policy: Pick<EgressPolicy, "allowPrivate" | "lookup"> = {},
): Promise<{ address: string; family: number }> {
  const fam = isIP(host);
  const addrs = fam
    ? [{ address: host, family: fam }]
    : await (policy.lookup ?? defaultLookup)(host).catch((e: Error) => {
        throw new EgressRefused(`host does not resolve (${(e as NodeJS.ErrnoException).code ?? "dns error"})`);
      });
  if (!addrs.length) throw new EgressRefused("host does not resolve");
  if (!policy.allowPrivate && addrs.some((a) => isBlockedAddress(a.address)))
    throw new EgressRefused("target address is not public");
  return addrs[0]!;
}

export function egressFetch(policy: EgressPolicy = {}): EgressFetch {
  const maxBytes = policy.maxBytes ?? 256 * 1024;
  const timeoutMs = policy.timeoutMs ?? 8000;
  return async (url, init = {}) => {
    const u = checkUrl(url, policy);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const timedOut = () =>
      deadline.aborted ? new EgressTimeout(`no complete response within ${timeoutMs} ms`) : new Error("aborted");
    const pinned = await Promise.race([
      resolvePublic(host, policy),
      new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(timedOut()), { once: true })),
    ]);
    const mod = u.protocol === "https:" ? https : http;
    return new Promise<EgressResponse>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const req = mod.request(
        {
          protocol: u.protocol,
          hostname: host,
          port: u.port || undefined,
          path: `${u.pathname}${u.search}`,
          method: init.method ?? "GET",
          headers: init.headers,
          servername: isIP(host) ? undefined : host,
          agent: false, // no connection reuse across pinned checks
          // pin the connection to the address that was checked
          lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) =>
            opts?.all
              ? cb(null, [{ address: pinned.address, family: pinned.family }])
              : cb(null, pinned.address, pinned.family)) as unknown as http.RequestOptions["lookup"],
          signal,
        },
        (res) => {
          const header = (n: string) => {
            const v = res.headers[n.toLowerCase()];
            return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v;
          };
          if (init.readBody === false) {
            done(() =>
              resolve({
                status: res.statusCode ?? 0,
                address: pinned.address,
                headers: { get: header },
                text: async () => "",
                json: async () => null,
              }),
            );
            res.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              const e = new EgressRefused(`response larger than ${maxBytes} bytes`);
              done(() => reject(e));
              req.destroy(e);
              return;
            }
            chunks.push(c);
          });
          res.on("end", () =>
            done(() => {
              const body = Buffer.concat(chunks).toString("utf8");
              resolve({
                status: res.statusCode ?? 0,
                address: pinned.address,
                headers: { get: header },
                text: async () => body,
                json: async () => JSON.parse(body),
              });
            }),
          );
          res.on("error", (e) => done(() => reject(signal.aborted ? timedOut() : e)));
          res.on("aborted", () => done(() => reject(signal.aborted ? timedOut() : new Error("response aborted"))));
        },
      );
      req.on("error", (e) => done(() => reject(signal.aborted ? timedOut() : e)));
      if (init.body) req.write(init.body);
      req.end();
    });
  };
}
