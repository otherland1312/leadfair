// @relation(US-356, scope=file)
// Works-council-safe statistics (§87 (1) Nr. 6 BetrVG): analytics show team-level
// numbers only, unless an owner of the workspace switches per-person counts on; the switch is audited
// and the console links a one-page description for the works council and the DPO (/info/works-council).
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import { fail, UUID, type App, type RouteHelpers } from "../http/index.ts";
import { brandHeader, pageHeaderImg } from "../branding/routes.ts";
import { esc, PUBLIC_HEADERS, publicPage } from "../mail/tokens.ts";

export async function perPersonEnabled(q: Queryable, tenantId: string): Promise<boolean> {
  return Boolean(
    (await q.query("select per_person from analytics_setting where tenant_id = $1", [tenantId])).rows[0]?.per_person,
  );
}

const INFO = {
  de: {
    title: "Statistiken in leadfair: Hinweise für Betriebsrat und Datenschutz",
    body: [
      [
        "Was zählt leadfair?",
        "leadfair zählt Gespräche einer Messe: gesamt, heute, nach Kontaktart, Einschätzung (A/B/C), Quelle, offene Zusagen, ohne Zuständigen und im CRM.",
      ],
      [
        "Standard: nur Teamzahlen",
        "Ab Werk zeigen Live-Zahlen und Debriefing nur Summen für das ganze Messeteam. Exporte (CSV, Excel) und die Lead-Liste enthalten dann keine Spalte, wer ein Gespräch erfasst hat. Nur die Detailansicht eines einzelnen Gesprächs zeigt, wer es erfasst hat, damit das Team daran weiterarbeiten kann. Über die Programmierschnittstelle (API) und im CRM steht die erfassende Person je Gespräch, wenn Ihr Unternehmen diese Anbindungen einrichtet.",
      ],
      [
        "Zahlen je Person nur nach Freigabe",
        "Eine Inhaberin oder ein Inhaber des Arbeitsbereichs kann Zahlen je Person einschalten. Gezählt werden dann die Gespräche, die mit der Anmeldung einer Person erfasst wurden; Erfassungen auf einem gemeinsamen Gerät erscheinen als ein Gerät, nicht als Person. Das ist eine technische Einrichtung, die zur Überwachung von Verhalten oder Leistung geeignet ist (§ 87 Abs. 1 Nr. 6 BetrVG). Schalten Sie sie erst nach Zustimmung des Betriebsrats bzw. einer Betriebsvereinbarung ein.",
      ],
      [
        "Nachvollziehbar",
        "Jedes Ein- und Ausschalten steht mit Person, Zeit und Notiz im Prüfprotokoll des Arbeitsbereichs.",
      ],
      [
        "Keine Leistungsbewertung durch leadfair",
        "leadfair bildet keine Ranglisten und bewertet keine Personen. Die Einschätzung A/B/C bezieht sich auf den Kontakt, nicht auf das Standpersonal.",
      ],
      ["Ansprechpartner", "Fragen beantwortet die oder der Datenschutzbeauftragte Ihres Unternehmens."],
    ],
  },
  en: {
    title: "Statistics in leadfair: notes for the works council and data protection",
    body: [
      [
        "What does leadfair count?",
        "leadfair counts the conversations of an event: total, today, by contact type, rating (A/B/C), source, open promises, unassigned and in the CRM.",
      ],
      [
        "Default: team numbers only",
        "Out of the box, live numbers and the debrief show totals for the whole event team. Exports (CSV, Excel) and the lead list then have no column saying who captured a conversation. Only the detail view of a single conversation shows who captured it, so the team can work on it. The programming interface (API) and the CRM carry the capturing person per conversation when your company sets up these connections.",
      ],
      [
        "Per-person numbers only when switched on",
        "An owner of the workspace can switch on per-person numbers. They then count the conversations captured with a person's own sign-in; captures on a shared device appear as one device, not as a person. This is a technical device suited to monitor behaviour or performance (§ 87 (1) no. 6 BetrVG, German Works Constitution Act). Switch it on only after the works council agreed or a works agreement allows it.",
      ],
      ["Traceable", "Every change of the switch is in the workspace audit log with person, time and note."],
      [
        "No performance rating by leadfair",
        "leadfair builds no rankings and rates no people. The A/B/C rating is about the contact, not the booth staff.",
      ],
      ["Contact", "Your company's data protection officer answers questions."],
    ],
  },
} as const;

export function registerWorksCouncilRoutes(app: App, d: { db: Db }, h: RouteHelpers) {
  const { need, body, ctxOf } = h;
  app.get("/api/privacy/analytics-setting", async (c) => {
    const p = need(c, "analytics.read");
    const r = (
      await d.db.read(p.tenantId, (q) =>
        q.query(
          "select s.per_person, s.note, s.updated_by, s.updated_at, u.email from analytics_setting s left join app_user u on s.updated_by = 'user:' || u.id::text where s.tenant_id = $1",
          [p.tenantId],
        ),
      )
    ).rows[0];
    // the member's e-mail, not the internal principal id
    return c.json({
      perPerson: Boolean(r?.per_person),
      note: r?.note ?? null,
      updatedBy: r ? (r.email ?? "member") : null,
      updatedAt: r?.updated_at ?? null,
      infoUrl: "/info/works-council",
    });
  });
  app.put("/api/privacy/analytics-setting", async (c) => {
    const p = need(c, "privacy.manage");
    // the customer decides; in the product that is an owner of the workspace
    if (p.kind !== "user" || p.role !== "owner") fail(403, "only an owner of the workspace can change this setting");
    const b = await body(c, AnalyticsSettingBody);
    if (b.perPerson && !b.note)
      fail(422, "note_required", {
        message: "say on what basis per-person numbers are switched on (e.g. works agreement of 2027-01-10)",
      });
    await d.db.command(ctxOf(c, p), async (tx) => {
      const prev =
        (await tx.q("select per_person from analytics_setting where tenant_id = $1", [p.tenantId])).rows[0]
          ?.per_person ?? false;
      await tx.q(
        `insert into analytics_setting (tenant_id, per_person, note, updated_by) values ($1, $2, $3, $4)
         on conflict (tenant_id) do update set per_person = excluded.per_person, note = excluded.note, updated_by = excluded.updated_by, updated_at = now()`,
        [p.tenantId, b.perPerson, b.note ?? null, p.ref],
      );
      await tx.audit("analytics.per_person_changed", "tenant", p.tenantId, {
        from: prev,
        to: b.perPerson,
        note: b.note ?? null,
      });
    });
    return c.json({ perPerson: b.perPerson, note: b.note ?? null });
  });

  // one page for the works council and the DPO (public, no tenant data). the console links it with `w=<workspace
  // id>`, so the page carries that workspace's logo (public by design) as its header; nothing else of the workspace
  app.get("/info/works-council", async (c) => {
    const l = c.req.query("lang") === "en" ? "en" : "de";
    const t = INFO[l];
    const w = c.req.query("w");
    const ws = w && UUID.test(w) ? w.toLowerCase() : null;
    const logo = ws
      ? await d.db.read(ws, async (q) => {
          const name = (await q.query("select name from tenant where id = $1", [ws])).rows[0]?.name as
            string | undefined;
          return name ? brandHeader(q, ws, null, name) : null;
        })
      : null;
    const keep = logo ? `&w=${ws}` : "";
    const inner =
      t.body
        .map(([hd, tx]) => `<h2 style="font-size:1.15rem;margin-top:1.4rem">${esc(hd)}</h2><p>${esc(tx)}</p>`)
        .join("") +
      `<p style="margin-top:2rem"><a href="/info/works-council?lang=${l === "de" ? "en" : "de"}${keep}">${l === "de" ? "English" : "Deutsch"}</a></p>`;
    return c.body(publicPage(l, t.title, inner, { logoHtml: logo ? pageHeaderImg(logo) : null }), 200, {
      ...PUBLIC_HEADERS,
      "cache-control": "public, max-age=3600",
    });
  });
}

/**
 * rows of an export as the customer may see them: the derived marketing permission
 * (never the raw booth flag) and the capturer only while per-person statistics are switched on.
 */
export async function exportView<T extends { lead: { id: string } }>(
  q: Queryable,
  tenantId: string,
  rows: T[],
): Promise<(T & { marketingPermission: boolean; capturedByShown?: string | null })[]> {
  const perPerson = await perPersonEnabled(q, tenantId);
  const ids = rows.map((r) => r.lead.id);
  const ok = new Set<string>(
    ids.length
      ? // set-based form of lead_marketing_permission (same rule; one index scan for large exports)
        (
          await q.query(
            `select cr.lead_id as id from consent_record cr where cr.tenant_id = $1 and cr.lead_id = any($2::uuid[]) and cr.purpose = 'marketing_email'
             and cr.withdrawn_at is null and cr.doi_status = 'confirmed' and cr.doi_recipient_hash is not null
             and not exists (select 1 from suppression s where s.tenant_id = cr.tenant_id and s.subject_hash = cr.doi_recipient_hash)`,
            [tenantId, ids],
          )
        ).rows.map((r) => r.id as string)
      : [],
  );
  return rows.map((r) => ({
    ...r,
    marketingPermission: ok.has(r.lead.id),
    ...(perPerson ? {} : { capturedByShown: null }),
  }));
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** PUT /api/privacy/analytics-setting */
export const AnalyticsSettingBody = z
  .object({ perPerson: z.boolean(), note: z.string().max(500).trim().optional() })
  .strict();
