// Record/replay of CRM HTTP traffic for the connector contract suite (ADR-012: "recorded HTTP
// fixtures", Polly.js-style, without the dependency). One cassette per test case.
//   record: pass requests to a real target (vendor sandbox or the simulator) and save them
//   replay: answer from the cassette; requests must arrive in the recorded order and match
// Secrets never reach a cassette: request auth headers are not stored, OAuth secrets and tokens are
// redacted in bodies, and hosts are replaced by a placeholder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Fetch } from "../http.ts";

export interface Interaction {
  request: { method: string; path: string; query?: Record<string, string>; body?: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
}
export interface Cassette {
  name: string;
  /** where it was recorded: a vendor sandbox, or the in-repo simulator (synthetic fixture) */
  source: "sandbox" | "simulator";
  recordedAt: string;
  meta: { seed: string; now: string };
  interactions: Interaction[];
}

const KEEP_HEADERS = /^(content-type|retry-after|location|sforce-limit-info|x-hubspot-ratelimit-.*)$/i;
const SECRET_KEYS = new Set([
  "client_secret",
  "code",
  "code_verifier",
  "refresh_token",
  "access_token",
  "id_token",
  "signature",
  "token",
  "password",
]);

function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v))
      o[k] =
        SECRET_KEYS.has(k) && typeof x === "string"
          ? `redacted-${k}`
          : k === "instance_url" && typeof x === "string"
            ? "https://redacted.my.salesforce.com"
            : redact(x);
    return o;
  }
  return v;
}

function parseBody(body: BodyInit | null | undefined, contentType: string): unknown {
  if (body === undefined || body === null) return undefined;
  const s = String(body);
  if (contentType.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(s));
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function normRequest(url: string, init: RequestInit = {}): Interaction["request"] {
  const u = new URL(url);
  const headers = new Headers(init.headers);
  const query = Object.fromEntries([...u.searchParams].sort(([a], [b]) => a.localeCompare(b)));
  // Paths that embed a token (HubSpot access-token info) are redacted like bodies.
  const path = u.pathname.replace(/(\/oauth\/v1\/(?:access|refresh)-tokens\/)[^/]+/, "$1redacted");
  const body = redact(parseBody(init.body, headers.get("content-type") ?? ""));
  return {
    method: (init.method ?? "GET").toUpperCase(),
    path,
    ...(Object.keys(query).length ? { query } : {}),
    ...(body !== undefined ? { body } : {}),
  };
}

const canon = (v: unknown): string =>
  v === undefined
    ? ""
    : JSON.stringify(v, (_k, x) =>
        x && typeof x === "object" && !Array.isArray(x)
          ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
          : x,
      );

export class CassetteRecorder {
  readonly interactions: Interaction[] = [];
  private readonly inner: Fetch;
  constructor(inner: Fetch) {
    this.inner = inner;
  }
  fetch: Fetch = async (url, init) => {
    const res = await this.inner(url, init);
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : "";
    } catch {
      /* nothing to do */
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (KEEP_HEADERS.test(k)) headers[k.toLowerCase()] = v;
    });
    this.interactions.push({
      request: normRequest(url, init),
      response: { status: res.status, headers, body: redact(body) },
    });
    return new Response(text === "" ? null : text, { status: res.status, headers: res.headers });
  };
  save(file: string, c: Omit<Cassette, "interactions" | "recordedAt">) {
    mkdirSync(dirname(file), { recursive: true });
    const out: Cassette = { ...c, recordedAt: new Date().toISOString(), interactions: this.interactions };
    writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
  }
}

export class CassettePlayer {
  readonly cassette: Cassette;
  private next = 0;
  constructor(file: string) {
    if (!existsSync(file))
      throw new Error(`missing cassette ${file}: record it with CRM_CONTRACT_MODE=record (see README)`);
    this.cassette = JSON.parse(readFileSync(file, "utf8")) as Cassette;
  }
  fetch: Fetch = async (url, init) => {
    const got = normRequest(url, init);
    const want = this.cassette.interactions[this.next];
    if (!want) throw new Error(`cassette ${this.cassette.name}: unexpected extra request ${got.method} ${got.path}`);
    const same =
      want.request.method === got.method &&
      want.request.path === got.path &&
      canon(want.request.query) === canon(got.query) &&
      canon(want.request.body) === canon(got.body);
    if (!same) {
      throw new Error(
        `cassette ${this.cassette.name}: request #${this.next} differs\n  recorded: ${canon(want.request)}\n  actual:   ${canon(got)}`,
      );
    }
    this.next++;
    const body = typeof want.response.body === "string" ? want.response.body : JSON.stringify(want.response.body);
    return new Response(want.response.status === 204 || body === "" ? null : body, {
      status: want.response.status,
      headers: want.response.headers,
    });
  };
  /** every recorded interaction was used */
  done() {
    return this.next === this.cassette.interactions.length;
  }
  remaining() {
    return this.cassette.interactions.length - this.next;
  }
}
