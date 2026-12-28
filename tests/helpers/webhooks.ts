// Fake webhook receiver for webhook tests (SPEC-18): a real HTTP server on 127.0.0.1 whose behaviour can
// be switched at run time: ok, 5xx, slow, hang (timeout), down (connection refused), 410, redirect,
// flaky (fail the first n requests), duplicate-sensitive. Verification challenges are
// answered separately (`challenge`), whatever the mode, and recorded in `challenges`. Every received request is recorded with
// its headers, raw body and whether the signature verified.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifyWebhook } from "../../apps/api/src/webhooks/signature.ts";

export type Mode =
  | { kind: "ok" }
  | { kind: "status"; code: number }
  | { kind: "slow"; ms: number }
  | { kind: "hang" }
  | { kind: "down" }
  | { kind: "redirect" }
  | { kind: "flaky"; failures: number };

export interface Received {
  id: string;
  timestamp: string;
  signature: string;
  body: string;
  json: any;
  at: number;
  answered: number;
}

export class Receiver {
  readonly received: Received[] = [];
  mode: Mode = { kind: "ok" };
  /** endpoint verification: echo the challenge (default), refuse it (403) or answer wrongly */
  challenge: "echo" | "refuse" | "wrong" = "echo";
  /** verification requests seen (not in `received`) */
  readonly challenges: Received[] = [];
  private server: http.Server | null = null;
  private sockets = new Set<import("node:net").Socket>();
  port = 0;
  /** request counter for flaky mode */
  private n = 0;

  async start(port = 0) {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let parsed: any = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          /* nothing to do */
        }
        if (parsed?.type === "webhook.verification") {
          this.challenges.push({
            id: String(req.headers["webhook-id"]),
            timestamp: String(req.headers["webhook-timestamp"]),
            signature: String(req.headers["webhook-signature"]),
            body,
            json: parsed,
            at: Date.now(),
            answered: this.challenge === "refuse" ? 403 : 200,
          });
          if (this.challenge === "refuse") return void res.writeHead(403).end("no");
          if (this.challenge === "wrong") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
          return void res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ challenge: parsed.data?.challenge }));
        }
        const m = this.mode;
        const answer = (code: number) => {
          let json: any = null;
          try {
            json = JSON.parse(body);
          } catch {
            /* nothing to do */
          }
          this.received.push({
            id: String(req.headers["webhook-id"]),
            timestamp: String(req.headers["webhook-timestamp"]),
            signature: String(req.headers["webhook-signature"]),
            body,
            json,
            at: Date.now(),
            answered: code,
          });
          if (code === 302) res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end();
          else res.writeHead(code, { "content-type": "text/plain" }).end(code < 300 ? "ok" : "nope");
        };
        if (m.kind === "ok") return answer(200);
        if (m.kind === "status") return answer(m.code);
        if (m.kind === "redirect") return answer(302);
        if (m.kind === "slow") return void setTimeout(() => answer(200), m.ms);
        if (m.kind === "hang") {
          // never answers: the sender times out (recorded with answered = 0)
          this.received.push({
            id: String(req.headers["webhook-id"]),
            timestamp: String(req.headers["webhook-timestamp"]),
            signature: String(req.headers["webhook-signature"]),
            body,
            json: null,
            at: Date.now(),
            answered: 0,
          });
          return;
        }
        if (m.kind === "flaky") return answer(++this.n <= m.failures ? 503 : 200);
        answer(500);
      });
    });
    this.server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  /** stop listening (connection refused) but keep the port for a later restart */
  async down() {
    this.mode = { kind: "down" };
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  async up(mode: Mode = { kind: "ok" }) {
    this.mode = mode;
    if (!this.server) await this.start(this.port);
  }

  async stop() {
    await this.down();
  }

  ok(id: string) {
    return this.received.filter((r) => r.id === id && r.answered >= 200 && r.answered < 300);
  }

  verified(secret: string, r: Received, nowSec?: number) {
    return verifyWebhook(
      secret,
      { id: r.id, timestamp: r.timestamp, signature: r.signature, body: r.body },
      nowSec === undefined ? {} : { nowSec },
    );
  }
}
