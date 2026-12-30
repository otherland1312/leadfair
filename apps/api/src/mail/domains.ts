// @relation(US-119, REQ-F-051, scope=file)
// Tenant sending domain: the admin enters a domain, the console shows the DNS
// records to publish (DKIM key of the platform, return path MX + SPF, DMARC), "Verify" checks them and
// names the missing or wrong record in plain words. DOI and follow-up mails leave only from an active
// domain (`domain_unverified` otherwise).
import { createCipheriv, createDecipheriv, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { fail, type App, type RouteHelpers } from "../http/index.ts";
import { dns, type DnsResolver } from "./dns.ts";
import type { DkimKey } from "./mime.ts";

export interface MailDomainConfig {
  /** SPF include of the relay (SES: amazonses.com) */
  spfInclude: string;
  /** MX host of the return-path subdomain (SES eu-central-1 custom MAIL FROM) */
  returnPathMx: string;
  /** subdomain label of the return path (bounce.<domain>) */
  returnPathLabel: string;
}
export const mailDomainConfig = (env: NodeJS.ProcessEnv = process.env): MailDomainConfig => ({
  spfInclude: env.MAIL_SPF_INCLUDE ?? "amazonses.com",
  returnPathMx: (env.MAIL_RETURN_PATH_MX ?? "feedback-smtp.eu-central-1.amazonses.com").toLowerCase(),
  returnPathLabel: env.MAIL_RETURN_PATH_LABEL ?? "bounce",
});

export type RecordKey = "dkim" | "return_path_mx" | "spf" | "dmarc";
export interface DnsRecord {
  key: RecordKey;
  type: "TXT" | "MX";
  /** full name (FQDN) */
  name: string;
  /** the name without the zone, for panels that append the domain themselves */
  host: string;
  /** MX: the mail server only; the priority is its own field */
  value: string;
  priority?: number;
  /** DMARC: only when the domain has none yet (an existing policy is kept) */
  optional?: boolean;
}
export interface RecordCheck {
  key: RecordKey;
  ok: boolean;
  /**
   * missing: nothing at the name; mismatch: found, but another value; doubled_host: found at
   * <name>.<domain> (the panel appended the domain); truncated: a cut-off value (255-character limit)
   */
  reason: null | "missing" | "mismatch" | "doubled_host" | "truncated";
  name: string;
  /** the existing DMARC policy that is kept (p=reject, …) */
  found?: string;
}

const hostOf = (name: string, domain: string) =>
  name === domain ? "@" : name.endsWith(`.${domain}`) ? name.slice(0, -domain.length - 1) : name;

export function domainRecords(domain: string, selector: string, publicKey: string, cfg: MailDomainConfig): DnsRecord[] {
  const rp = `${cfg.returnPathLabel}.${domain}`;
  const r = (x: Omit<DnsRecord, "host">): DnsRecord => ({ ...x, host: hostOf(x.name, domain) });
  return [
    r({ key: "dkim", type: "TXT", name: `${selector}._domainkey.${domain}`, value: `v=DKIM1; k=rsa; p=${publicKey}` }),
    r({ key: "return_path_mx", type: "MX", name: rp, value: cfg.returnPathMx, priority: 10 }),
    r({ key: "spf", type: "TXT", name: rp, value: `v=spf1 include:${cfg.spfInclude} ~all` }),
    r({
      key: "dmarc",
      type: "TXT",
      name: `_dmarc.${domain}`,
      value: `v=DMARC1; p=none; adkim=r; aspf=r`,
      optional: true,
    }),
  ];
}

const squash = (s: string) => s.replace(/\s+/g, "");

function judge(rec: DnsRecord, found: string[], cfg: MailDomainConfig): { ok: boolean; found?: string } {
  if (rec.key === "dkim") {
    const want = /p=([A-Za-z0-9+/=]+)/.exec(rec.value)![1]!;
    return { ok: found.some((v) => /v=DKIM1/i.test(v) && squash(v).includes(`p=${want}`)) };
  }
  if (rec.key === "return_path_mx") return { ok: found.includes(cfg.returnPathMx) };
  if (rec.key === "spf") {
    const spf = found.filter((v) => /^v=spf1\b/i.test(v.trim()));
    // two SPF records are invalid (RFC 7208 §3.2): a mismatch
    return {
      ok:
        spf.length === 1 &&
        new RegExp(`(^|\\s)include:${cfg.spfInclude.replace(/\./g, "\\.")}(?=\\s|$)`, "i").test(spf[0]!),
    };
  }
  const d = found.find((v) => /^v=DMARC1;\s*p=(none|quarantine|reject)\b/i.test(v.trim()));
  return d ? { ok: true, found: /p=(none|quarantine|reject)/i.exec(d)![0]!.toLowerCase() } : { ok: false };
}

/** Checks every record; DMARC accepts any valid policy the customer already has. */
export async function verifyRecords(
  records: DnsRecord[],
  r: DnsResolver,
  cfg: MailDomainConfig,
): Promise<RecordCheck[]> {
  const look = async (rec: DnsRecord, name: string) => {
    try {
      return rec.type === "MX" ? await r.mx(name) : await r.txt(name);
    } catch {
      return [];
    }
  };
  const out: RecordCheck[] = [];
  for (const rec of records) {
    const found = await look(rec, rec.name);
    const j = judge(rec, found, cfg);
    let reason: RecordCheck["reason"] = j.ok ? null : found.length ? "mismatch" : "missing";
    const domain = rec.host === "@" ? rec.name : rec.name.slice(rec.host.length + 1);
    // the two traps of German hosting panels, named
    if (reason === "missing" && judge(rec, await look(rec, `${rec.name}.${domain}`), cfg).ok) reason = "doubled_host";
    if (reason === "mismatch" && rec.key === "dkim") {
      const want = squash(rec.value);
      if (found.some((v) => squash(v).length >= 200 && want.startsWith(squash(v)))) reason = "truncated";
    }
    out.push({ key: rec.key, ok: j.ok, reason, name: rec.name, ...(j.found ? { found: j.found } : {}) });
  }
  return out;
}

// ---------- DKIM key at rest: AES-256-GCM, key = HMAC(dkim subkey of keys.ts, tenant), AAD = domain row id ----------
const sealKey = (key: Buffer, tenantId: string) => createHmac("sha256", key).update(`dkim-seal:${tenantId}`).digest();
export function sealPrivateKey(key: Buffer, tenantId: string, id: string, pem: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sealKey(key, tenantId), iv);
  c.setAAD(Buffer.from(id));
  const ct = Buffer.concat([c.update(pem, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
export function openPrivateKey(key: Buffer, tenantId: string, id: string, sealed: Buffer): string {
  const d = createDecipheriv("aes-256-gcm", sealKey(key, tenantId), sealed.subarray(0, 12));
  d.setAAD(Buffer.from(id));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]).toString("utf8");
}

export interface Sender {
  domainId: string;
  domain: string;
  address: string;
  returnPath: string;
  dkim: DkimKey;
}
// @relation(US-119-AC2, scope=range_start)
/** The active sending domain of a tenant, or null (sends are blocked). */
export async function activeSender(
  q: Queryable,
  tenantId: string,
  dkimKey: Buffer,
  cfg: MailDomainConfig,
): Promise<Sender | null> {
  const r = (
    await q.query(
      "select id, domain, from_local, dkim_selector, dkim_private_key from sending_domain where tenant_id = $1 and deleted_at is null and status = 'active'",
      [tenantId],
    )
  ).rows[0];
  if (!r) return null;
  return {
    domainId: r.id,
    domain: r.domain,
    address: `${r.from_local}@${r.domain}`,
    returnPath: `${r.from_local}@${cfg.returnPathLabel}.${r.domain}`,
    dkim: {
      domain: r.domain,
      selector: r.dkim_selector,
      privateKey: openPrivateKey(dkimKey, tenantId, r.id, r.dkim_private_key),
    },
  };
}
// @relation(US-119-AC2, scope=range_end)

export const DomainBody = z
  .object({
    // "https://www.kessler.example/", "messe@kessler.example" and "kessler.example." all mean kessler.example
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .transform((v) =>
        v
          .replace(/^[a-z]+:\/\//, "")
          .replace(/^[^@/]*@/, "")
          .replace(/[/?#].*$/, "")
          .replace(/^www\./, "")
          .replace(/\.$/, ""),
      )
      .pipe(
        z
          .string()
          .max(253)
          .regex(
            /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
            "Enter only the domain, for example kessler.example",
          ),
      ),
    fromLocal: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/)
      .default("messe"),
  })
  .strict();

const view = (r: any, cfg: MailDomainConfig) => ({
  id: r.id,
  domain: r.domain,
  fromAddress: `${r.from_local}@${r.domain}`,
  status: r.status,
  records: domainRecords(r.domain, r.dkim_selector, r.dkim_public_key, cfg),
  lastCheck: r.last_check ?? null,
  checkedAt: r.checked_at,
  verifiedAt: r.verified_at,
});

export function registerDomainRoutes(
  app: App,
  d: { db: Db; dkimKey: Buffer },
  h: RouteHelpers,
  cfg: MailDomainConfig = mailDomainConfig(),
) {
  const { db } = d;
  const { need, body, ctxOf } = h;
  const live = (q: Queryable, t: string) =>
    q.query("select * from sending_domain where tenant_id = $1 and deleted_at is null", [t]);

  app.get("/api/mail/domain", async (c) => {
    const p = need(c, "privacy.manage");
    const r = (await db.read(p.tenantId, (q) => live(q, p.tenantId))).rows[0];
    return c.json({ domain: r ? view(r, cfg) : null });
  });

  app.post("/api/mail/domain", async (c) => {
    const p = need(c, "privacy.manage");
    const b = await body(c, DomainBody);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const selector = `lc${randomBytes(4).toString("hex")}`;
    const row = await db.command(ctxOf(c, p), async (tx) => {
      // a new domain replaces the old one (MVP: one live domain per workspace)
      const old = await tx.q(
        "update sending_domain set deleted_at = now() where tenant_id = $1 and deleted_at is null returning id, domain",
        [p.tenantId],
      );
      const id = (await tx.q("select gen_random_uuid() as id")).rows[0].id as string;
      const ins = (
        await tx.q(
          "insert into sending_domain (tenant_id, id, domain, from_local, dkim_selector, dkim_public_key, dkim_private_key, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *",
          [
            p.tenantId,
            id,
            b.domain,
            b.fromLocal,
            selector,
            (publicKey as Buffer).toString("base64"),
            sealPrivateKey(d.dkimKey, p.tenantId, id, privateKey as string),
            p.ref,
          ],
        )
      ).rows[0];
      await tx.audit("mail.domain_added", "sending_domain", id, {
        domain: b.domain,
        replaced: old.rows.map((o) => o.domain),
      });
      return ins;
    });
    return c.json({ domain: view(row, cfg) }, 201);
  });

  app.post("/api/mail/domain/verify", async (c) => {
    const p = need(c, "privacy.manage");
    const r = (await db.read(p.tenantId, (q) => live(q, p.tenantId))).rows[0];
    if (!r) fail(404, "no sending domain yet");
    const checks = await verifyRecords(domainRecords(r.domain, r.dkim_selector, r.dkim_public_key, cfg), dns(), cfg);
    const ok = checks.every((x) => x.ok);
    const row = await db.command(ctxOf(c, p), async (tx) => {
      const u = (
        await tx.q(
          "update sending_domain set status = $3, last_check = $4, checked_at = now(), verified_at = case when $3 = 'active' then coalesce(verified_at, now()) else verified_at end where tenant_id = $1 and id = $2 returning *",
          [p.tenantId, r.id, ok ? "active" : r.status === "active" ? "failed" : "pending", JSON.stringify(checks)],
        )
      ).rows[0];
      await tx.audit(ok ? "mail.domain_verified" : "mail.domain_check_failed", "sending_domain", r.id, {
        domain: r.domain,
        failed: checks.filter((x) => !x.ok).map((x) => `${x.key}:${x.reason}`),
      });
      return u;
    });
    return c.json({ domain: view(row, cfg), checks, active: ok });
  });

  app.delete("/api/mail/domain", async (c) => {
    const p = need(c, "privacy.manage");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q(
        "update sending_domain set deleted_at = now() where tenant_id = $1 and deleted_at is null returning id, domain",
        [p.tenantId],
      );
      for (const x of r.rows) await tx.audit("mail.domain_removed", "sending_domain", x.id, { domain: x.domain });
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "no sending domain");
    return c.json({ removed: true });
  });
}
