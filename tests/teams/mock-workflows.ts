// @relation(US-261, scope=file)
// Mock Teams Workflows server: stands in for "When a Teams webhook request is received" flows. No
// Microsoft call is ever made by the tests. Each flow has an id and a signature; the URL looks like a real trigger
// URL (path /workflows/<id>/triggers/manual/paths/invoke, query sig=…) on 127.0.0.1 over http (the dev egress
// overrides allow loopback in tests only).
//   - records every POST (flow, parsed body, bytes, time)
//   - answers 202 Accepted by default, like Workflows
//   - scripted answers per flow: 401 / 403 / 404 / 429 (+ Retry-After) / 5xx, consumed in order, then the default
//   - checks: wrong sig -> 401; body > 28 KB -> 413; not an Adaptive Card message -> 400
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";

export const WORKFLOWS_MAX_BYTES = 28 * 1024;

export interface RecordedPost {
  flow: string;
  body: any;
  raw: string;
  bytes: number;
  at: number;
  status: number;
}
export interface Scripted {
  status: number;
  headers?: Record<string, string>;
  delayMs?: number;
}

export class MockWorkflows {
  readonly posts: RecordedPost[] = [];
  private readonly flows = new Map<string, { sig: string; script: Scripted[]; fallback: Scripted }>();
  private server: http.Server | null = null;
  port = 0;

  async start() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const u = new URL(req.url ?? "/", "http://x");
        const m = /^\/workflows\/([A-Za-z0-9-]+)\/triggers\/manual\/paths\/invoke$/.exec(u.pathname);
        const flow = m ? this.flows.get(m[1]!) : undefined;
        const raw = Buffer.concat(chunks).toString("utf8");
        const answer = (s: Scripted) => {
          const rec = {
            flow: m?.[1] ?? "?",
            raw,
            bytes: Buffer.byteLength(raw),
            at: Date.now(),
            status: s.status,
            body: (() => {
              try {
                return JSON.parse(raw);
              } catch {
                return null;
              }
            })(),
          };
          this.posts.push(rec);
          const send = () => {
            res.writeHead(s.status, { "content-type": "application/json", ...(s.headers ?? {}) });
            res.end(s.status >= 400 ? JSON.stringify({ error: { code: String(s.status) } }) : "");
          };
          if (s.delayMs) setTimeout(send, s.delayMs);
          else send();
        };
        if (req.method !== "POST" || !flow) return answer({ status: 404 });
        if (u.searchParams.get("sig") !== flow.sig) return answer({ status: 401 });
        if (Buffer.byteLength(raw) > WORKFLOWS_MAX_BYTES) return answer({ status: 413 });
        let j: any = null;
        try {
          j = JSON.parse(raw);
        } catch {
          /* nothing to do */
        }
        if (
          j?.type !== "message" ||
          j?.attachments?.[0]?.contentType !== "application/vnd.microsoft.card.adaptive" ||
          j.attachments[0].content?.type !== "AdaptiveCard"
        )
          return answer({ status: 400 });
        answer(flow.script.shift() ?? flow.fallback);
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.port = (this.server!.address() as { port: number }).port;
    return this;
  }

  /** a new flow; returns its trigger URL */
  flow(o: { fallback?: Scripted } = {}): { id: string; url: string; sig: string } {
    const id = randomUUID().replace(/-/g, "").slice(0, 24);
    const sig = randomBytes(24).toString("base64url");
    this.flows.set(id, { sig, script: [], fallback: o.fallback ?? { status: 202 } });
    return {
      id,
      sig,
      url: `http://127.0.0.1:${this.port}/workflows/${id}/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=${sig}`,
    };
  }
  /** queue answers for the next posts of a flow */
  script(flowId: string, ...s: Scripted[]) {
    this.flows.get(flowId)!.script.push(...s);
  }
  /** change the default answer (e.g. the flow was deleted: 404 from now on) */
  setFallback(flowId: string, s: Scripted) {
    this.flows.get(flowId)!.fallback = s;
  }
  /** delivered cards of a flow (2xx only), oldest first */
  cards(flowId: string) {
    return this.posts.filter((p) => p.flow === flowId && p.status >= 200 && p.status < 300);
  }
  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

/** the Adaptive Card of a recorded post */
export const cardOf = (p: RecordedPost) => p.body?.attachments?.[0]?.content;
/** every TextBlock / Fact text of a card, joined (for assertions) */
export function cardText(p: RecordedPost): string {
  const out: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === "TextBlock") out.push(n.text);
    if (n.type === "FactSet") for (const f of n.facts) out.push(`${f.title}: ${f.value}`);
    if (n.type === "Action.OpenUrl") out.push(`[${n.title}](${n.url})`);
    for (const v of Object.values(n)) if (typeof v === "object") walk(v);
  };
  walk(cardOf(p));
  return out.join("\n");
}
