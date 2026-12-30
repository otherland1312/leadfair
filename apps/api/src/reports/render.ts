// @relation(US-352-AC1, scope=file)
// AC5: the one-page management report as PDF (German by default, English on request). Board-ready and
// neutral: the customer's logo top left, the 'via leadfair' mark top right, numbers before anything
// else, one A4 page. The console page (apps/console/src/pages/report.tsx) shows the same figures with the same
// formatting rules (fmt below); tests/console/report.spec.ts compares the two.
import type { Figures, Label, PersonRow, PreviousEvent } from "./figures.ts";
import { costDelta, percent } from "./figures.ts";
import { COST_LINES, type CostLine, type EventCost } from "./cost.ts";
import { A4, buildPdf, fit, measure, PdfPage, wrap, type PdfImage, type Rgb } from "./pdf.ts";

export type ReportLang = "de" | "en";

export const DASH = "—";
const locale = (l: ReportLang) => (l === "de" ? "de-DE" : "en-GB");

/** The display rules shared with the console page (same output for the same input). */
export const fmt = {
  int: (n: number, l: ReportLang) => new Intl.NumberFormat(locale(l)).format(n),
  /** a total: whole euros unless it has cents */
  eur: (cents: number | null, l: ReportLang) =>
    cents === null
      ? DASH
      : new Intl.NumberFormat(locale(l), {
          style: "currency",
          currency: "EUR",
          minimumFractionDigits: cents % 100 ? 2 : 0,
          maximumFractionDigits: cents % 100 ? 2 : 0,
        }).format(cents / 100),
  /** a per-lead figure: always with cents */
  eurExact: (cents: number | null, l: ReportLang) =>
    cents === null
      ? DASH
      : new Intl.NumberFormat(locale(l), {
          style: "currency",
          currency: "EUR",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(cents / 100),
  pct: (p: number | null, l: ReportLang) => (p === null ? DASH : l === "de" ? `${p} %` : `${p}%`),
  /** a signed per-lead difference: "+750,00 €" / "-€319.09" */
  eurDelta: (cents: number, l: ReportLang) =>
    new Intl.NumberFormat(locale(l), {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      signDisplay: "exceptZero",
    })
      .format(cents / 100)
      .replace("\u2212", "-"),
  date: (iso: string, l: ReportLang, timeZone = "Europe/Berlin") =>
    new Intl.DateTimeFormat(locale(l), { day: "2-digit", month: "2-digit", year: "numeric", timeZone }).format(
      new Date(iso),
    ),
  dateTime: (iso: string, l: ReportLang, timeZone = "Europe/Berlin") =>
    new Intl.DateTimeFormat(locale(l), {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone,
    }).format(new Date(iso)),
};

export const TYPE_WORD: Record<string, Label> = {
  customer: { de: "Kunde", en: "Customer" },
  prospect: { de: "Interessent", en: "Prospect" },
  competitor: { de: "Wettbewerber", en: "Competitor" },
  applicant: { de: "Bewerber", en: "Applicant" },
  press: { de: "Presse", en: "Press" },
  other: { de: "Sonstige", en: "Other" },
};

export const COST_WORD: Record<CostLine, Label> = {
  standSpace: { de: "Standfläche", en: "Stand space" },
  standBuild: { de: "Standbau", en: "Stand construction" },
  travel: { de: "Reise und Hotel", en: "Travel and hotel" },
  staff: { de: "Personal", en: "Staff" },
  other: { de: "Sonstiges", en: "Other" },
};

const T = {
  de: {
    title: "Messebericht",
    asOf: "Stand",
    provisional: "vorläufig: die Messe läuft noch",
    leads: "Leads",
    leadsSub: "Kunden und Interessenten",
    top: "Top-Leads",
    perLead: "Kosten pro Lead",
    perTop: "Kosten pro Top-Lead",
    costTotal: "Messekosten gesamt",
    costNone:
      "Messekosten nicht erfasst. Kosten pro Lead erscheinen, sobald die Kosten auf der Berichtsseite eingetragen sind.",
    costHidden: "Messekosten sehen nur Inhaber, Admins und Messeverantwortliche.",
    byType: "Gespräche nach Kontaktart",
    conversations: "Gespräche gesamt",
    split: "Leads nach Einschätzung",
    splitScore: "Leads nach Score (Einschätzung aus)",
    leadsTotal: "Leads gesamt",
    quality: "Lead-Qualität",
    qEmail: "mit E-Mail-Adresse",
    qDoi: "mit bestätigter Werbeeinwilligung (DOI)",
    qIntention: "mit beantwortetem Anliegen",
    qPromise: "mit mindestens einer Zusage",
    qCrm: "im CRM ohne Fehler",
    noCrm: "kein CRM verbunden",
    of: "von",
    promises: "Zusagen",
    open: "offen",
    done: "erledigt",
    topList: "Top-Gespräche",
    noTop: "Keine Top-Gespräche.",
    more: "weitere",
    perPerson: "Je Person (im Arbeitsbereich freigegeben)",
    pConv: "Gespräche",
    pLeads: "Leads",
    pTop: "Top-Leads",
    teamOnly: "Teamzahlen. Zahlen je Person erscheinen nur, wenn der Arbeitsbereich sie freigibt (Betriebsrat).",
    created: "Erstellt",
    device: "Gerät",
    formerMember: "Ehemaliges Mitglied",
    moreIn: "weitere in leadfair (Leads)",
    scoreNote: "Score = Punkte aus den Antworten des Fragebogens, 0–100 (Einschätzung für diese Messe ausgeschaltet).",
    empty: "Noch keine Gespräche auf dieser Messe. Der Bericht füllt sich, während das Team erfasst.",
    vs: "ggü.",
    compare: "Vergleich mit {name}: Kosten pro Lead {lead}, pro Top-Lead {top}",
  },
  en: {
    title: "Fair report",
    asOf: "As of",
    provisional: "provisional: the fair is still running",
    leads: "Leads",
    leadsSub: "customers and prospects",
    top: "Top leads",
    perLead: "Cost per lead",
    perTop: "Cost per top lead",
    costTotal: "Total fair cost",
    costNone: "Fair cost not entered. Cost per lead appears once the cost is entered on the report page.",
    costHidden: "Only owners, admins and event managers see the fair cost.",
    byType: "Conversations by contact type",
    conversations: "Conversations in total",
    split: "Leads by rating",
    splitScore: "Leads by score (rating off)",
    leadsTotal: "Leads in total",
    quality: "Lead quality",
    qEmail: "with e-mail address",
    qDoi: "with confirmed marketing consent (DOI)",
    qIntention: "with intention answered",
    qPromise: "with at least one promise",
    qCrm: "in the CRM without error",
    noCrm: "no CRM connected",
    of: "of",
    promises: "Promises",
    open: "open",
    done: "done",
    topList: "Top conversations",
    noTop: "No top conversations.",
    more: "more",
    perPerson: "Per person (enabled for the workspace)",
    pConv: "Conversations",
    pLeads: "Leads",
    pTop: "Top leads",
    teamOnly: "Team totals. Per-person numbers appear only when the workspace enables them (works council).",
    created: "Created",
    device: "Device",
    formerMember: "Former member",
    moreIn: "more in leadfair (Leads)",
    scoreNote: "Score = points from the questionnaire answers, 0–100 (rating switched off for this event).",
    empty: "No conversations at this event yet. The report fills as the team captures.",
    vs: "vs",
    compare: "Compared with {name}: cost per lead {lead}, per top lead {top}",
  },
} as const;
export const REPORT_TEXT = T;

export interface ReportMeta {
  eventName: string;
  startsOn: string | null;
  endsOn: string | null;
  /** null: the event has no dates, so neither "provisional" nor "closed" */
  closed: boolean | null;
  timeZone: string;
  generatedAt: string;
  /** the workspace name: shown in place of a logo when there is none */
  company: string;
  logo: PdfImage | null;
  /** the previous closed event with a cost (only when the reader sees costs) */
  previous?: PreviousEvent | null;
}

/**
 * an event is closed when its last day (end date, else start date) lies before today in its time zone;
 * without any date we do not know (null: the report says neither).
 */
export function eventClosed(startsOn: string | null, endsOn: string | null, today: string): boolean | null {
  const last = endsOn ?? startsOn;
  return last === null ? null : last < today;
}

/** "messebericht-sps-2026-nuernberg.pdf" (German umlauts spelled out, other marks dropped) */
export function reportFileName(eventName: string, lang: ReportLang): string {
  const slug =
    eventName
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/Ä/g, "Ae")
      .replace(/Ö/g, "Oe")
      .replace(/Ü/g, "Ue")
      .replace(/ß/g, "ss")
      .replace(/ł/g, "l")
      .replace(/Ł/g, "L")
      .replace(/ı/g, "i")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/ø/g, "o")
      .replace(/Ø/g, "O")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase()
      .slice(0, 60)
      .replace(/-$/, "") || "event";
  return `${lang === "de" ? "messebericht" : "fair-report"}-${slug}.pdf`;
}

/** the translated label of a per-person row */
export function personLabel(r: Pick<PersonRow, "kind" | "name">, lang: ReportLang): string {
  if (r.kind === "device") return `${T[lang].device}: ${r.name ?? "?"}`;
  return r.name ?? T[lang].formerMember;
}

const INK: Rgb = [0.11, 0.13, 0.17];
const MUTED: Rgb = [0.4, 0.43, 0.48];
const RULE: Rgb = [0.84, 0.86, 0.89];
const PANEL: Rgb = [0.96, 0.97, 0.98];
const BAR: Rgb = [0.2, 0.3, 0.45];

const levelLabel = (l: Label, lang: ReportLang) => (lang === "de" ? l.de : l.en);

/** "Top-Leads (Hot)" */
export const topWord = (f: Figures, lang: ReportLang) => `${T[lang].top} (${levelLabel(f.topLevel.label, lang)})`;
export const shareText = (n: number, of: number, lang: ReportLang) =>
  `${fmt.int(n, lang)} ${T[lang].of} ${fmt.int(of, lang)}`;

/** the event's dates: "12.05.2026 – 16.05.2026" (or one date, or nothing) */
export function eventDates(startsOn: string | null, endsOn: string | null, lang: ReportLang): string {
  const d = (s: string) => fmt.date(`${s}T12:00:00Z`, lang, "UTC");
  if (startsOn && endsOn && startsOn !== endsOn) return `${d(startsOn)} – ${d(endsOn)}`;
  return startsOn ? d(startsOn) : endsOn ? d(endsOn) : "";
}

export function renderReportPdf(
  f: Figures,
  cost: EventCost | null,
  costVisible: boolean,
  meta: ReportMeta,
  lang: ReportLang,
): Buffer {
  const t = T[lang];
  const p = new PdfPage();
  const L = 48;
  const R = A4.width - 48;
  const W = R - L;
  const BOTTOM = A4.height - 56;

  // ---- header: customer logo (or name) left, 'via leadfair' right ----
  const images: Record<string, PdfImage> = {};
  if (meta.logo) {
    const maxH = 36;
    const maxW = 180;
    let h = maxH;
    let w = (meta.logo.width * h) / meta.logo.height;
    if (w > maxW) {
      w = maxW;
      h = (meta.logo.height * w) / meta.logo.width;
    }
    images.Logo = meta.logo;
    p.image("Logo", L, 40 + (maxH - h) / 2, w, h);
  } else p.text(L, 64, fit(meta.company, 14, W - 120, true), { size: 14, bold: true, color: INK });
  p.text(R, 62, "via leadfair", { size: 8, color: MUTED, align: "right" });
  p.line(L, 86, R, 86, { color: RULE, width: 0.75 });

  // ---- title ----
  p.text(L, 112, t.title, { size: 20, bold: true, color: INK });
  p.text(L, 132, fit(meta.eventName, 13, W, true), { size: 13, bold: true, color: INK });
  const sub = [
    eventDates(meta.startsOn, meta.endsOn, lang),
    `${t.asOf} ${fmt.dateTime(meta.generatedAt, lang, meta.timeZone)}`,
    meta.closed === false ? t.provisional : null,
  ]
    .filter(Boolean)
    .join("  ·  ");
  p.text(L, 148, fit(sub, 9, W), { size: 9, color: MUTED });

  // ---- key figures (numbers first) ----
  const prev = costVisible && meta.previous ? meta.previous : null;
  const delta = prev ? costDelta(f, prev) : null;
  const vsLine = (d: number | null | undefined) =>
    prev && d !== null && d !== undefined ? `${fmt.eurDelta(d, lang)} ${t.vs} ${prev.name}` : undefined;
  const gap = 8;
  const bw = (W - gap * 3) / 4;
  const ky = 164;
  // a label that does not fit (long level names, "Top-Leads (Score 70–100)") puts the level on the small line
  const topLabel = topWord(f, lang);
  const [topMain, topSmall] =
    measure(topLabel, 8.5, true) <= bw - 20 ? [topLabel, undefined] : [t.top, levelLabel(f.topLevel.label, lang)];
  const kpis: [string, string, string?][] = [
    [fmt.int(f.leads, lang), t.leads, t.leadsSub],
    [fmt.int(f.topLevel.count, lang), topMain, topSmall],
    [costVisible ? fmt.eurExact(f.cost?.perLeadCents ?? null, lang) : DASH, t.perLead, vsLine(delta?.perLeadCents)],
    [
      costVisible ? fmt.eurExact(f.cost?.perTopLeadCents ?? null, lang) : DASH,
      t.perTop,
      vsLine(delta?.perTopLeadCents),
    ],
  ];
  // the comparison line may take two lines (long event names): the boxes grow by one line then
  const kh = prev ? 71 : 62;
  kpis.forEach(([v, label, small], i) => {
    const x = L + i * (bw + gap);
    p.rect(x, ky, bw, kh, { fill: PANEL });
    p.text(x + 10, ky + 28, fit(v, 20, bw - 20, true), { size: 20, bold: true, color: INK });
    p.text(x + 10, ky + 44, fit(label, 8.5, bw - 20, true), { size: 8.5, bold: true, color: INK });
    if (small) {
      const ls = wrap(small, 7.5, bw - 20);
      const two = ls.length > 2 ? [ls[0]!, fit(ls.slice(1).join(" "), 7.5, bw - 20)] : ls;
      two.forEach((line, j) => p.text(x + 10, ky + 55 + j * 9, line, { size: 7.5, color: MUTED }));
    }
  });

  // ---- cost line ----
  let y = ky + kh + 18;
  if (!costVisible) {
    p.text(L, y, t.costHidden, { size: 9, color: MUTED });
    y += 14;
  } else if (!cost) {
    for (const line of wrap(t.costNone, 9, W)) {
      p.text(L, y, line, { size: 9, color: MUTED });
      y += 12;
    }
    y += 2;
  } else {
    const w = p.text(L, y, `${t.costTotal}: `, { size: 9.5, bold: true, color: INK });
    p.text(L + w, y, fmt.eur(cost.totalCents, lang), { size: 9.5, bold: true, color: INK });
    y += 13;
    if (cost.lines) {
      const parts = COST_LINES.filter((k) => cost.lines![k] !== null).map(
        (k) => `${levelLabel(COST_WORD[k], lang)} ${fmt.eur(cost.lines![k], lang)}`,
      );
      for (const line of wrap(parts.join("  ·  "), 8.5, W)) {
        p.text(L, y, line, { size: 8.5, color: MUTED });
        y += 11;
      }
    }
    y += 3;
  }
  if (prev) {
    const line = t.compare
      .replace("{name}", prev.name)
      .replace("{lead}", fmt.eurExact(prev.perLeadCents, lang))
      .replace("{top}", fmt.eurExact(prev.perTopLeadCents, lang));
    p.text(L, y, fit(line, 8.5, W), { size: 8.5, color: MUTED });
    y += 12;
  }

  // ---- no conversations yet: say so (as the page does) instead of a page of zeros ----
  if (f.conversations === 0) {
    y += 14;
    for (const line of wrap(t.empty, 11, W)) {
      p.text(L, y, line, { size: 11, color: INK });
      y += 15;
    }
    footer(p, f, t, meta, lang, L, R, W);
    return buildPdf({
      pages: [p],
      images,
      title: `${t.title}: ${meta.eventName}`,
      lang: lang === "de" ? "de-DE" : "en-GB",
      createdAt: new Date(meta.generatedAt),
    });
  }

  // ---- two tables: contact types | rating split ----
  y += 10;
  const colW = (W - 24) / 2;
  const table = (x: number, y0: number, title: string, rows: [string, string][], total: [string, string]) => {
    let yy = y0;
    p.text(x, yy, title, { size: 10.5, bold: true, color: INK });
    yy += 6;
    p.line(x, yy, x + colW, yy, { color: RULE });
    for (const [k, v] of rows) {
      yy += 14;
      p.text(x, yy, fit(k, 9, colW - 60), { size: 9, color: INK });
      p.text(x + colW, yy, v, { size: 9, color: INK, align: "right" });
    }
    yy += 5;
    p.line(x, yy, x + colW, yy, { color: RULE });
    yy += 13;
    p.text(x, yy, total[0], { size: 9, bold: true, color: INK });
    p.text(x + colW, yy, total[1], { size: 9, bold: true, color: INK, align: "right" });
    return yy;
  };
  const yl = table(
    L,
    y,
    t.byType,
    f.byType.map((r) => [levelLabel(TYPE_WORD[r.key]!, lang), fmt.int(r.count, lang)]),
    [t.conversations, fmt.int(f.conversations, lang)],
  );
  const yr = table(
    L + colW + 24,
    y,
    f.split.basis === "rating" ? t.split : t.splitScore,
    f.split.rows.map((r) => [levelLabel(r.label, lang), fmt.int(r.count, lang)]),
    [t.leadsTotal, fmt.int(f.leads, lang)],
  );
  y = Math.max(yl, yr);
  // what the score is, for a reader outside the sales team
  if (f.split.basis === "score") {
    y += 14;
    p.text(L, y, fit(t.scoreNote, 7.5, W), { size: 7.5, color: MUTED });
  }
  y += 26;

  // ---- lead quality ----
  p.text(L, y, t.quality, { size: 10.5, bold: true, color: INK });
  y += 6;
  p.line(L, y, R, y, { color: RULE });
  const q = f.quality;
  const qRows: [string, { n: number; of: number } | null][] = [
    [t.qEmail, q.email],
    [t.qDoi, q.doi],
    [t.qIntention, q.intention],
    [t.qPromise, q.promise],
    [t.qCrm, q.crm],
  ];
  const barX = L + 300;
  const barW = W - 300 - 50;
  for (const [label, s] of qRows) {
    y += 15;
    p.text(L, y, label, { size: 9, color: INK });
    if (!s) {
      p.text(L + 290, y, t.noCrm, { size: 9, color: MUTED, align: "right" });
      p.text(R, y, DASH, { size: 9, color: INK, align: "right" });
      continue;
    }
    p.text(L + 290, y, shareText(s.n, s.of, lang), { size: 9, color: MUTED, align: "right" });
    const pc = percent(s);
    p.rect(barX, y - 7, barW, 7, { fill: PANEL });
    if (pc) p.rect(barX, y - 7, (barW * pc) / 100, 7, { fill: BAR });
    p.text(R, y, fmt.pct(pc, lang), { size: 9, bold: true, color: INK, align: "right" });
  }
  y += 18;
  const pw = p.text(L, y, `${t.promises}: `, { size: 9, bold: true, color: INK });
  p.text(L + pw, y, `${fmt.int(f.promises.open, lang)} ${t.open}  ·  ${fmt.int(f.promises.done, lang)} ${t.done}`, {
    size: 9,
    color: INK,
  });

  // @relation(US-356, scope=range_start)
  // ---- per person: at most 8 rows; more are summed in a '+ N more' row ----
  const PP_MAX = 8;
  // @relation(US-356, scope=range_end)
  const perPersonH = f.perPerson ? 30 + Math.min(f.perPerson.length, PP_MAX) * 13 + 10 : 0;

  // ---- top conversations: two columns, as many as fit ----
  y += 26;
  p.text(L, y, `${t.topList} (${levelLabel(f.topLevel.label, lang)})`, { size: 10.5, bold: true, color: INK });
  y += 6;
  p.line(L, y, R, y, { color: RULE });
  if (!f.top.length) {
    y += 15;
    p.text(L, y, t.noTop, { size: 9, color: MUTED });
  } else {
    const rowsFit = Math.max(1, Math.floor((BOTTOM - perPersonH - y - 18) / 13));
    const capacity = rowsFit * 2;
    const cw = (W - 24) / 2;
    const shown = f.top.length <= capacity ? f.top.length : capacity - 1; // one slot for "+ N more"
    const items = f.top.slice(0, shown).map((r) => (r.company ? `${r.name} · ${r.company}` : r.name));
    if (shown < f.top.length) items.push(`+ ${fmt.int(f.top.length - shown, lang)} ${t.moreIn}`);
    const perCol = Math.ceil(items.length / 2);
    items.forEach((s, i) => {
      const col = i < perCol ? 0 : 1;
      const row = col ? i - perCol : i;
      p.text(L + col * (cw + 24), y + 15 + row * 13, fit(s, 9, cw), { size: 9, color: INK });
    });
    y += 15 + (perCol - 1) * 13;
  }

  if (f.perPerson) {
    y += 26;
    p.text(L, y, t.perPerson, { size: 10.5, bold: true, color: INK });
    y += 6;
    p.line(L, y, R, y, { color: RULE });
    y += 13;
    const cols = [R - 140, R - 70, R];
    [t.pConv, t.pLeads, t.pTop].forEach((h, i) =>
      p.text(cols[i]!, y, h, { size: 8, bold: true, color: MUTED, align: "right" }),
    );
    const all = f.perPerson;
    const shown = all.length <= PP_MAX ? all : all.slice(0, PP_MAX - 1);
    const rest = all.slice(shown.length);
    const rows: [string, number, number, number][] = shown.map((r) => [
      personLabel(r, lang),
      r.conversations,
      r.leads,
      r.topLeads,
    ]);
    if (rest.length)
      rows.push([
        `+ ${fmt.int(rest.length, lang)} ${t.more}`,
        ...(["conversations", "leads", "topLeads"] as const).map((k) => rest.reduce((s, r) => s + r[k], 0)),
      ] as [string, number, number, number]);
    for (const [label, ...vals] of rows) {
      y += 13;
      p.text(L, y, fit(label, 9, cols[0]! - L - 80), { size: 9, color: INK });
      vals.forEach((v, i) => p.text(cols[i]!, y, fmt.int(v, lang), { size: 9, color: INK, align: "right" }));
    }
  }

  footer(p, f, t, meta, lang, L, R, W);
  return buildPdf({
    pages: [p],
    images,
    title: `${t.title}: ${meta.eventName}`,
    lang: lang === "de" ? "de-DE" : "en-GB",
    createdAt: new Date(meta.generatedAt),
  });
}

function footer(
  p: PdfPage,
  f: Figures,
  t: (typeof T)[ReportLang],
  meta: ReportMeta,
  lang: ReportLang,
  L: number,
  R: number,
  W: number,
) {
  p.line(L, A4.height - 40, R, A4.height - 40, { color: RULE });
  if (!f.perPerson) p.text(L, A4.height - 28, fit(t.teamOnly, 7.5, W - 170), { size: 7.5, color: MUTED });
  p.text(R, A4.height - 28, `${t.created} ${fmt.dateTime(meta.generatedAt, lang, meta.timeZone)} · leadfair`, {
    size: 7.5,
    color: MUTED,
    align: "right",
  });
}
