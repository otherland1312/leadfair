// @relation(US-119, scope=file)
// Mail provider seam (SPEC-23, P2). One interface, four implementations:
//   SmtpRelayProvider   PRODUCTION: an EU relay over SMTP submission with STARTTLS + AUTH (SES SMTP
//                       eu-central-1 `email-smtp.eu-central-1.amazonaws.com:587`, or an EU ESP). The
//                       platform DKIM-signs with the tenant domain key; the relay host is allow-listed.
//   SmtpProvider        dev/CI: plain SMTP to a local catcher (Mailpit in docker compose). Refuses
//                       non-loopback hosts and NODE_ENV=production.
//   EuMailProviderStub  production without configuration: refuses to send, so nothing leaves silently.
//   MemoryMailProvider  tests.
// MAIL_PROVIDER=smtp-relay | smtp | eu-stub | memory   (production: smtp-relay)
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { readFileSync } from "node:fs";
import { buildMime, headerSafe, type MailMessage } from "./mime.ts";

export type { MailAttachment, MailMessage, DkimKey } from "./mime.ts";
export { buildMime } from "./mime.ts";

export interface MailProvider {
  readonly name: string;
  send(m: MailMessage): Promise<{ providerMessageId: string }>;
}

export class MailProviderError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

export class EuMailProviderStub implements MailProvider {
  readonly name = "eu-stub";
  async send(): Promise<{ providerMessageId: string }> {
    throw new MailProviderError("no EU mail provider is configured on this server (MAIL_PROVIDER)", false);
  }
}

export class MemoryMailProvider implements MailProvider {
  readonly name = "memory";
  readonly sent: MailMessage[] = [];
  failNext = 0;
  async send(m: MailMessage) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new MailProviderError("simulated provider outage", true);
    }
    this.sent.push(m);
    return { providerMessageId: `mem-${this.sent.length}` };
  }
}

interface SmtpOpts {
  host: string;
  port: number;
  /** relay: STARTTLS required, AUTH PLAIN */
  relay?: { user: string; pass: string; ca?: string; servername?: string };
  ehloName?: string;
}

/** SMTP client: one connection per message (volumes are small: DOI + follow-up per lead). */
class SmtpClient {
  private o: SmtpOpts;
  constructor(o: SmtpOpts) {
    this.o = o;
  }
  async send(m: MailMessage): Promise<{ providerMessageId: string }> {
    const data = buildMime(m).replace(/^\./gm, "..");
    let sock: Socket | TLSSocket = netConnect({ host: this.o.host, port: this.o.port });
    sock.setTimeout(15_000);
    let reader = lineReader(sock);
    const expect = async (code: number) => {
      const reply = await reader();
      // only the reply code; the reply text usually echoes the recipient's address
      if (!reply.startsWith(String(code)))
        throw new MailProviderError(`SMTP: expected ${code}, got ${reply.slice(0, 3)}`, reply.startsWith("4"));
      return reply;
    };
    const cmd = async (line: string, code: number) => {
      sock.write(`${line}\r\n`);
      return expect(code);
    };
    const ehlo = `EHLO ${this.o.ehloName ?? "leadfair.local"}`;
    try {
      await expect(220);
      await cmd(ehlo, 250);
      if (this.o.relay) {
        // never AUTH or DATA over plain text to a relay
        await cmd("STARTTLS", 220);
        sock.removeAllListeners("data");
        sock = await new Promise<TLSSocket>((resolve, reject) => {
          const t = tlsConnect(
            {
              socket: sock as Socket,
              servername: this.o.relay!.servername ?? this.o.host,
              ...(this.o.relay!.ca ? { ca: this.o.relay!.ca } : {}),
              minVersion: "TLSv1.2",
            },
            () => resolve(t),
          );
          t.once("error", reject);
        });
        sock.setTimeout(15_000);
        reader = lineReader(sock);
        await cmd(ehlo, 250);
        await cmd(`AUTH PLAIN ${Buffer.from(`\0${this.o.relay.user}\0${this.o.relay.pass}`).toString("base64")}`, 235);
      }
      await cmd(`MAIL FROM:<${headerSafe(m.returnPath ?? m.from.address)}>`, 250);
      await cmd(`RCPT TO:<${headerSafe(m.to)}>`, 250);
      await cmd("DATA", 354);
      sock.write(data);
      const done = await cmd(".", 250);
      sock.write("QUIT\r\n");
      // SES answers "250 Ok <ses-message-id>"; keep only a safe token, never the free text
      const ref = /^250 Ok ([A-Za-z0-9-]{8,100})/.exec(done)?.[1];
      return { providerMessageId: ref ?? m.messageId };
    } catch (e) {
      if (e instanceof MailProviderError) throw e;
      throw new MailProviderError(`SMTP connection failed: ${(e as Error).message}`, true);
    } finally {
      sock.end();
    }
  }
}

export class SmtpProvider implements MailProvider {
  readonly name = "smtp";
  private c: SmtpClient;
  constructor(o: { host: string; port: number }) {
    if (process.env.NODE_ENV === "production")
      throw new Error("SmtpProvider (dev mail catcher) is refused in production");
    if (!["127.0.0.1", "localhost", "::1", "mailpit"].includes(o.host))
      throw new Error("SmtpProvider only talks to a local mail catcher");
    this.c = new SmtpClient(o);
  }
  send(m: MailMessage) {
    return this.c.send(m);
  }
}

/** Production relay: STARTTLS + AUTH, host allow-list (SMTP_RELAY_ALLOWED_HOSTS, default the SES EU endpoints). */
export class SmtpRelayProvider implements MailProvider {
  readonly name: string;
  private c: SmtpClient;
  /** SES configuration set put on every message (required for an SES host) */
  readonly configurationSet: string | undefined;
  constructor(o: {
    host: string;
    port: number;
    user: string;
    pass: string;
    allowedHosts: string[];
    ca?: string;
    name?: string;
    ehloName?: string;
    configurationSet?: string;
  }) {
    if (!o.allowedHosts.includes(o.host))
      throw new Error(`SMTP relay host ${o.host} is not in SMTP_RELAY_ALLOWED_HOSTS`);
    if (!o.user || !o.pass) throw new Error("SMTP relay needs SMTP_USER and SMTP_PASSWORD");
    // without a configuration set SES publishes no bounce/complaint events with our message tags
    if (/\.amazonaws\.com$/.test(o.host) && !o.configurationSet)
      throw new Error("SES relay needs MAIL_SES_CONFIGURATION_SET (event destination for bounces and complaints)");
    if (o.configurationSet && !/^[A-Za-z0-9_-]{1,64}$/.test(o.configurationSet))
      throw new Error("MAIL_SES_CONFIGURATION_SET: letters, digits, _ and - only");
    this.configurationSet = o.configurationSet;
    this.name = o.name ?? "smtp-relay";
    this.c = new SmtpClient({
      host: o.host,
      port: o.port,
      relay: { user: o.user, pass: o.pass, ...(o.ca ? { ca: o.ca } : {}) },
      ...(o.ehloName ? { ehloName: o.ehloName } : {}),
    });
  }
  send(m: MailMessage) {
    return this.c.send(this.configurationSet ? { ...m, configurationSet: this.configurationSet } : m);
  }
}

export const SES_EU_HOSTS = [
  "email-smtp.eu-central-1.amazonaws.com",
  "email-smtp.eu-west-1.amazonaws.com",
  "email-smtp.eu-north-1.amazonaws.com",
];

/** Reads complete SMTP replies (multi-line "250-" continuation until "250 "). */
function lineReader(sock: Socket | TLSSocket): () => Promise<string> {
  let buf = "";
  const waiting: ((s: string) => void)[] = [];
  const replies: string[] = [];
  let error: Error | null = null;
  const fail = (e: Error) => {
    error = e;
    while (waiting.length) waiting.shift()!("");
  };
  sock.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const w = waiting.shift();
        if (w) w(line);
        else replies.push(line);
      }
    }
  });
  sock.on("error", fail);
  sock.on("timeout", () => fail(new Error("SMTP timeout")));
  return () =>
    new Promise((resolve, reject) => {
      if (error) return reject(error);
      const r = replies.shift();
      if (r !== undefined) return resolve(r);
      waiting.push((s) => (error ? reject(error) : resolve(s)));
    });
}

export function makeMailProvider(env: NodeJS.ProcessEnv = process.env): MailProvider {
  const kind = env.MAIL_PROVIDER ?? (env.NODE_ENV === "production" ? "eu-stub" : "smtp");
  if (kind === "smtp")
    return new SmtpProvider({ host: env.SMTP_HOST ?? "127.0.0.1", port: Number(env.SMTP_PORT ?? 1025) });
  if (kind === "smtp-relay")
    return new SmtpRelayProvider({
      host: env.SMTP_HOST ?? "email-smtp.eu-central-1.amazonaws.com",
      port: Number(env.SMTP_PORT ?? 587),
      user: env.SMTP_USER ?? "",
      pass: env.SMTP_PASSWORD ?? "",
      allowedHosts: env.SMTP_RELAY_ALLOWED_HOSTS
        ? env.SMTP_RELAY_ALLOWED_HOSTS.split(",").map((s) => s.trim())
        : SES_EU_HOSTS,
      ...(env.SMTP_TLS_CA_FILE ? { ca: readFileSync(env.SMTP_TLS_CA_FILE, "utf8") } : {}),
      name: env.MAIL_PROVIDER_NAME ?? "ses",
      ...(env.MAIL_SES_CONFIGURATION_SET ? { configurationSet: env.MAIL_SES_CONFIGURATION_SET } : {}),
      ...(env.SMTP_EHLO_NAME ? { ehloName: env.SMTP_EHLO_NAME } : {}),
    });
  if (kind === "memory") return new MemoryMailProvider();
  if (kind === "eu-stub") return new EuMailProviderStub();
  throw new Error(`MAIL_PROVIDER must be smtp-relay|smtp|eu-stub|memory, got ${kind}`);
}
