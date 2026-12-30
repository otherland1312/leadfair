// @relation(US-229-AC3, US-248, US-229, US-229-AC7, scope=file)
// Key-account e-mail channel: the account owner who is not a leadfair member gets three lines by
// e-mail through the workspace's sending path: company, booth / event, and the colleague at the booth with a way to
// reach them (phone, Teams). Rules:
//   - no sign-in link for a non-member (they cannot sign in); the capturer's phone (their own profile
//     number) and effective Teams address (their own / admin-set address, else the sign-in e-mail; none when
//     switched off) instead; the visitor appears only as the company;
//   - a member owner who switched key-account alerts off gets nothing, also no e-mail;
//   - a member owner gets the e-mail only when the push could not reach them (push delivery skipped or dead:
//     no live device, invalid token, ended session); while the push is still being delivered the mail waits (retry);
//     the member variant keeps the link to the conversation (they can sign in);
//   - the send is claimed (push_send row "mail:owner", status 'sending' with a 60 s lease): two deliveries
//     never both send; after a crash the lease runs out and the next attempt sends (at least once).
// The owner's e-mail comes from the 24 h owner cache only (account_owner) and is used for nothing else (
// privacy). The mail carries no visitor name, e-mail or phone, no consent, rating or score.
import type { Db } from "@leadfair/db";
import type { SignalChannel, SignalChannelResult, SignalDelivery } from "@leadfair/domain";
import { OWNER_CACHE_MS } from "@leadfair/domain";
import type { MailProvider } from "../mail/provider.ts";
import { MailProviderError } from "../mail/provider.ts";
import { signalLinkRef } from "../push/routes.ts";
import { TEAMS_ADDRESS_SQL } from "../teams/address.ts";

export interface OwnerMailDeps {
  db: Db;
  mail: MailProvider;
  mailFrom: string;
  /** public origin of the API (a member's e-mail links through /s/:ref, which redirects to the console) */
  publicUrl: string;
  hashSecret: string;
}

const TARGET = "mail:owner";
/** a claimed send older than this is taken over by the next attempt (crash between claim and outcome) */
const CLAIM_LEASE_S = 60;
/** a member owner's mail waits this long for the push delivery to finish */
const WAIT_FOR_PUSH_MS = 5_000;
const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "keyaccount-mail" } });
const oneLine = (s: string) => s.replace(/[\r\n\t]+/g, " ").trim();

export interface OwnerMailVars {
  company: string;
  /** the colleague at the booth: display name (or first name) */
  name: string | null;
  // @relation(US-248, scope=range_start)
  /** their own phone number, E.164 */
  phone: string | null;
  // @relation(US-248, scope=range_end)
  /** their Teams address (default: sign-in e-mail) */
  teams: string | null;
  booth: string | null;
  event: string;
  /** members only: the conversation link (sign-in required); null for an owner outside leadfair */
  link: string | null;
}

export function ownerMailText(lang: "de" | "en", v: OwnerMailVars) {
  const company = oneLine(v.company).slice(0, 120);
  const who = v.name ? oneLine(v.name).slice(0, 80) : null;
  const where = v.booth ? oneLine(v.booth).slice(0, 20) : null;
  const phone = v.phone && /^\+[1-9][0-9]{6,14}$/.test(v.phone) ? v.phone : null;
  const teams = v.teams && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.teams) ? v.teams.slice(0, 200) : null;
  const event = oneLine(v.event).slice(0, 120);
  if (lang === "en") {
    const reach = [phone ? `phone ${phone}` : null, teams ? `Teams ${teams}` : null].filter(Boolean).join(" · ");
    const line2 = who
      ? reach
        ? `Reach ${who}: ${reach}.`
        : `Ask for ${who} at ${where ? `booth ${where}` : "the booth"}.`
      : `Call the booth${where ? ` ${where}` : ""} or come over.`;
    const line3 = v.link
      ? `Open the conversation (sign-in required): ${v.link}`
      : "Come over while the visitor is still there. This e-mail names only the company.";
    return {
      subject: `${company} (your customer) is at the booth now`,
      text: `${company} (your customer) is at ${where ? `booth ${where}` : "the booth"} at ${event} now${who ? `, talking to ${who}` : ""}.\n${line2}\n${line3}\n`,
    };
  }
  const reach = [phone ? `Telefon ${phone}` : null, teams ? `Teams ${teams}` : null].filter(Boolean).join(" · ");
  const line2 = who
    ? reach
      ? `${who} erreichen Sie so: ${reach}.`
      : `Fragen Sie am ${where ? `Stand ${where}` : "Stand"} nach ${who}.`
    : `Rufen Sie am Stand${where ? ` ${where}` : ""} an oder kommen Sie vorbei.`;
  const line3 = v.link
    ? `Gespräch öffnen (Anmeldung nötig): ${v.link}`
    : "Kommen Sie vorbei, solange der Besuch noch da ist. Diese E-Mail nennt nur die Firma.";
  return {
    subject: `${company} (Ihr Kunde) ist gerade am Stand`,
    text: `${company} (Ihr Kunde) ist jetzt ${where ? `an Stand ${where}` : "am Stand"} auf der ${event}${who ? ` und spricht mit ${who}` : ""}.\n${line2}\n${line3}\n`,
  };
}

export class OwnerMailChannel implements SignalChannel {
  readonly id = "mail";
  readonly kinds = ["key_account"] as const;
  private readonly deps: () => OwnerMailDeps;
  constructor(deps: OwnerMailDeps | (() => OwnerMailDeps)) {
    this.deps = typeof deps === "function" ? deps : () => deps;
  }

  async deliver(d: SignalDelivery): Promise<SignalChannelResult> {
    const { db, mail, mailFrom, publicUrl, hashSecret } = this.deps();
    const s = d.signal;
    const t = s.tenantId;
    if (!s.leadId) return { status: "skipped", reason: "no_conversation" };
    const ctx = await db.read(t, async (q) => {
      const a = (
        await q.query(
          `select la.account_name, la.owner_user_id, o.email, e.name as event_name, e.booth, e.languages
           from lead_account la join event e on e.tenant_id = la.tenant_id and e.id = la.event_id
           left join account_owner o on o.tenant_id = la.tenant_id and o.event_id = la.event_id and o.crm_key = la.crm_key and o.owner_ref = la.owner_ref
             and o.fetched_at > now() - $3 * interval '1 millisecond'
           where la.tenant_id = $1 and la.lead_id = $2 and la.status = 'matched'`,
          [t, s.leadId, OWNER_CACHE_MS],
        )
      ).rows[0];
      if (!a) return null;
      // the member's switch counts for every channel
      const off = a.owner_user_id
        ? !!(
            await q.query(
              "select 1 from push_pref where tenant_id = $1 and user_id = $2 and 'key_account' = any(kinds_off)",
              [t, a.owner_user_id],
            )
          ).rowCount
        : false;
      // what the push channel made of it (the outcome, not whether some token row exists)
      const push = a.owner_user_id
        ? (((
            await q.query(
              "select status from booth_signal_delivery where tenant_id = $1 and signal_id = $2 and channel = 'push'",
              [t, s.id],
            )
          ).rows[0]?.status as string | undefined) ?? null)
        : null;
      const capturer = s.actorUserId
        ? ((
            await q.query(
              `select u.display_name, m.phone, ${TEAMS_ADDRESS_SQL} as teams_address from app_user u left join membership m on m.tenant_id = $1 and m.user_id = u.id where u.id = $2`,
              [t, s.actorUserId],
            )
          ).rows[0] ?? null)
        : null;
      const done =
        (
          await q.query("select status from push_send where tenant_id = $1 and signal_id = $2 and device_id = $3", [
            t,
            s.id,
            TARGET,
          ])
        ).rows[0]?.status ?? null;
      return { ...a, off, push, capturer, done };
    });
    if (!ctx) return { status: "skipped", reason: "no_account" };
    if (ctx.done === "sent") return { status: "sent", detail: "already sent" };
    const member = !!ctx.owner_user_id;
    if (member) {
      if (ctx.off) return { status: "skipped", reason: "switched_off" };
      if (ctx.push === "succeeded") return { status: "skipped", reason: "owner_has_push" };
      // the push is still on its way: wait for its outcome before falling back to the e-mail
      if (ctx.push !== "skipped" && ctx.push !== "dead")
        return { status: "retry", error: "waiting_for_push", retryAfterMs: WAIT_FOR_PUSH_MS };
    }
    if (!ctx.email) return { status: "skipped", reason: "owner_email_unknown" };
    // claim the send; a fresh claim by another delivery means it is being sent right now
    const claimed = await db.command(sys(t), async (tx) => {
      const r = await tx.q(
        `insert into push_send (tenant_id, signal_id, device_id, status, attempts, provider) values ($1, $2, $3, 'sending', 1, 'mail')
         on conflict (tenant_id, signal_id, device_id) do update set status = 'sending', attempts = push_send.attempts + 1, updated_at = now()
           where push_send.status in ('retry', 'failed') or (push_send.status = 'sending' and push_send.updated_at < now() - $4 * interval '1 second')
         returning attempts`,
        [t, s.id, TARGET, CLAIM_LEASE_S],
      );
      return r.rows.length > 0;
    });
    if (!claimed) return { status: "retry", error: "mail_in_flight", retryAfterMs: CLAIM_LEASE_S * 1000 };
    const lang: "de" | "en" = Array.isArray(ctx.languages) && ctx.languages[0] === "en" ? "en" : "de";
    const link = member ? `${publicUrl.replace(/\/$/, "")}/s/${signalLinkRef(hashSecret, t, s.id)}` : null;
    const cap = ctx.capturer as {
      display_name: string | null;
      phone: string | null;
      teams_address: string | null;
    } | null;
    const m = ownerMailText(lang, {
      company: ctx.account_name ?? d.view.company ?? "",
      name: cap?.display_name?.trim() || d.view.actorFirstName,
      phone: cap?.phone ?? null,
      teams: cap?.teams_address ?? null,
      booth: ctx.booth,
      event: ctx.event_name ?? "",
      link,
    });
    const record = (status: string, err: string | null) =>
      db.command(sys(t), (tx) =>
        tx.q(
          "update push_send set status = $4, last_error = $5, updated_at = now() where tenant_id = $1 and signal_id = $2 and device_id = $3",
          [t, s.id, TARGET, status, err],
        ),
      );
    try {
      await mail.send({
        from: { name: "leadfair", address: mailFrom },
        to: ctx.email,
        subject: m.subject,
        text: m.text,
        attachments: [],
        messageId: `<keyacc.${s.id}@leadfair>`,
        tags: { tenant: t, message: s.id, kind: "key_account" },
      });
    } catch (e) {
      const retryable = !(e instanceof MailProviderError) || e.retryable;
      if (retryable) {
        await record("retry", "mail_provider");
        return { status: "retry", error: "mail_provider" };
      }
      await record("failed", "mail_refused");
      return { status: "failed", error: "mail_refused" };
    }
    await record("sent", null);
    return { status: "sent", detail: member ? "owner e-mail (no phone reached)" : "owner e-mail" };
  }
}
